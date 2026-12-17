import { connect } from "cloudflare:sockets";
import PostalMime from "postal-mime";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** One server response line, with IMAP literals pulled out and replaced by \u0000<index>\u0000 markers. */
type Response = { text: string; literals: Uint8Array[] };

/** A command argument sent as an IMAP literal, so any characters (including non-ASCII) are safe. */
type Lit = { literal: string };
type Part = string | Lit;

export type MailSummary = {
  uid: number;
  date: string;
  from: string;
  to: string;
  subject: string;
  flags: string[];
  size: number;
};

export type ReplyContext = {
  messageId: string;
  references: string;
  subject: string;
  from: string;
  replyTo: string[];
};

export type MailFull = {
  headers: { from: string; to: string; cc: string; date: string; subject: string; messageId: string };
  attachments: { filename: string; mimeType: string; bytes: number }[];
  text: string;
  truncated: boolean;
};

/** Plain atoms go inline; everything else becomes a literal. */
export function arg(s: string): Part {
  return /^[A-Za-z0-9._@-]+$/.test(s) ? s : { literal: s };
}

function indexOfCrlf(buf: Uint8Array, from: number): number {
  for (let i = from; i < buf.length - 1; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10) return i;
  }
  return -1;
}

/**
 * Minimal IMAP client for Cloudflare Workers.
 * Only LOGIN, LIST, EXAMINE, UID SEARCH, UID FETCH BODY.PEEK, APPEND (to Drafts) and LOGOUT are ever sent,
 * so no existing message can be modified, flagged as read, moved or deleted, and nothing can be sent.
 */
export class ImapClient {
  private buf: Uint8Array = new Uint8Array(0);
  private tagN = 0;

  private constructor(
    private socket: Socket,
    private reader: ReadableStreamDefaultReader<Uint8Array>,
    private writer: WritableStreamDefaultWriter<Uint8Array>,
  ) {}

  static async open(user: string, password: string): Promise<ImapClient> {
    const socket = connect({ hostname: "imap.mail.me.com", port: 993 }, { secureTransport: "on", allowHalfOpen: false });
    const client = new ImapClient(socket, socket.readable.getReader(), socket.writable.getWriter());
    await client.readLogical(); // server greeting
    await client.command(["LOGIN ", arg(user), " ", arg(password)], "LOGIN");
    return client;
  }

  async close(): Promise<void> {
    try {
      await this.command(["LOGOUT"], "LOGOUT");
    } catch {
      // The server may drop the connection right after BYE.
    }
    await this.socket.close().catch(() => undefined);
  }

  private async fill(): Promise<void> {
    const { value, done } = await this.reader.read();
    if (done || !value) throw new Error("IMAP connection closed");
    const next = new Uint8Array(this.buf.length + value.length);
    next.set(this.buf);
    next.set(value, this.buf.length);
    this.buf = next;
  }

  private async readLine(): Promise<Uint8Array> {
    let from = 0;
    for (;;) {
      const i = indexOfCrlf(this.buf, from);
      if (i >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        return line;
      }
      from = Math.max(0, this.buf.length - 1);
      await this.fill();
    }
  }

  private async readBytes(n: number): Promise<Uint8Array> {
    while (this.buf.length < n) await this.fill();
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }

  private async readLogical(): Promise<Response> {
    let text = "";
    const literals: Uint8Array[] = [];
    for (;;) {
      const line = dec.decode(await this.readLine());
      const m = /\{(\d+)\}$/.exec(line);
      if (!m) return { text: text + line, literals };
      text += `${line.slice(0, m.index)}\u0000${literals.length}\u0000`;
      literals.push(await this.readBytes(Number(m[1])));
    }
  }

  private async readContinuation(tag: string): Promise<void> {
    for (;;) {
      const line = dec.decode(await this.readLine());
      if (line.startsWith("+")) return;
      if (line.startsWith(`${tag} `)) throw new Error(`IMAP rejected command: ${line.slice(tag.length + 1)}`);
    }
  }

  /** Sends one tagged command and returns the untagged responses once the tagged status arrives. */
  private async command(parts: Part[], label: string): Promise<Response[]> {
    const tag = `a${++this.tagN}`;
    let line = `${tag} `;
    for (const p of parts) {
      if (typeof p === "string") {
        line += p;
        continue;
      }
      const bytes = enc.encode(p.literal);
      await this.writer.write(enc.encode(`${line}{${bytes.length}}\r\n`));
      await this.readContinuation(tag);
      await this.writer.write(bytes);
      line = "";
    }
    await this.writer.write(enc.encode(`${line}\r\n`));

    const untagged: Response[] = [];
    for (;;) {
      const r = await this.readLogical();
      if (r.text.startsWith(`${tag} `)) {
        const status = r.text.slice(tag.length + 1);
        if (!status.startsWith("OK")) throw new Error(`IMAP ${label} failed: ${status}`);
        return untagged;
      }
      untagged.push(r);
    }
  }

  private literalOrText(raw: string, literals: Uint8Array[]): string {
    const m = /^\u0000(\d+)\u0000$/.exec(raw);
    if (m) return dec.decode(literals[Number(m[1])]);
    return raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(["\\])/g, "$1") : raw;
  }

  async listFolders(): Promise<{ name: string; flags: string }[]> {
    const res = await this.command(['LIST "" "*"'], "LIST");
    const out: { name: string; flags: string }[] = [];
    for (const r of res) {
      const m = /^\* LIST \(([^)]*)\) (?:"(?:[^"\\]|\\.)"|NIL) (.*)$/.exec(r.text);
      if (m) out.push({ name: this.literalOrText(m[2], r.literals), flags: m[1] });
    }
    return out;
  }

  /** Opens a folder read-only (EXAMINE) and returns its message count. */
  async examine(folder: string): Promise<number> {
    const res = await this.command(["EXAMINE ", arg(folder)], "EXAMINE");
    for (const r of res) {
      const m = /^\* (\d+) EXISTS/.exec(r.text);
      if (m) return Number(m[1]);
    }
    return 0;
  }

  async searchUids(criteria: Part[]): Promise<number[]> {
    const res = await this.command(["UID SEARCH CHARSET UTF-8 ", ...criteria], "SEARCH");
    for (const r of res) {
      const m = /^\* SEARCH ?(.*)$/.exec(r.text);
      if (m) return m[1].split(" ").filter(Boolean).map(Number);
    }
    return [];
  }

  async fetchSummaries(uids: number[]): Promise<MailSummary[]> {
    if (uids.length === 0) return [];
    const items = "(UID FLAGS RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE)])";
    const res = await this.command([`UID FETCH ${uids.join(",")} ${items}`], "FETCH");
    const out: MailSummary[] = [];
    for (const r of res) {
      if (!/^\* \d+ FETCH/.test(r.text) || r.literals.length === 0) continue;
      const uid = Number(/UID (\d+)/.exec(r.text)?.[1]);
      const flags = (/FLAGS \(([^)]*)\)/.exec(r.text)?.[1] ?? "").split(" ").filter(Boolean);
      const size = Number(/RFC822\.SIZE (\d+)/.exec(r.text)?.[1] ?? 0);
      const mail = await PostalMime.parse(r.literals[0]);
      out.push({
        uid,
        date: mail.date ?? "",
        from: formatAddress(mail.from),
        to: (mail.to ?? []).map(formatAddress).join(", "),
        subject: mail.subject ?? "(no subject)",
        flags,
        size,
      });
    }
    return out.sort((a, b) => b.uid - a.uid);
  }

  /** Headers needed to thread a reply to one message of the examined folder. */
  async fetchReplyContext(uid: number): Promise<ReplyContext | null> {
    const res = await this.command([`UID FETCH ${uid} (BODY.PEEK[HEADER])`], "FETCH");
    const hit = res.find((r) => r.literals.length > 0);
    if (!hit) return null;
    const mail = await PostalMime.parse(hit.literals[0]);
    return {
      messageId: mail.messageId ?? "",
      references: mail.references ?? mail.inReplyTo ?? "",
      subject: mail.subject ?? "",
      from: formatAddress(mail.from),
      replyTo: (mail.replyTo ?? []).map(formatAddress),
    };
  }

  /** Stores a message in the Drafts folder. The only command that writes, and it only adds. */
  async appendDraft(message: string): Promise<void> {
    await this.command(["APPEND Drafts (\\Draft \\Seen) ", { literal: message }], "APPEND");
  }

  async fetchMessage(uid: number, maxChars: number): Promise<MailFull | null> {
    const res = await this.command([`UID FETCH ${uid} (BODY.PEEK[])`], "FETCH");
    const hit = res.find((r) => r.literals.length > 0);
    if (!hit) return null;
    const mail = await PostalMime.parse(hit.literals[0]);
    const body = mail.text?.trim() ? mail.text : htmlToText(mail.html ?? "");
    return {
      headers: {
        from: formatAddress(mail.from),
        to: (mail.to ?? []).map(formatAddress).join(", "),
        cc: (mail.cc ?? []).map(formatAddress).join(", "),
        date: mail.date ?? "",
        subject: mail.subject ?? "(no subject)",
        messageId: mail.messageId ?? "",
      },
      attachments: mail.attachments.map((a) => ({
        filename: a.filename ?? "(unnamed)",
        mimeType: a.mimeType,
        bytes: a.content instanceof ArrayBuffer ? a.content.byteLength : String(a.content).length,
      })),
      text: body.slice(0, maxChars),
      truncated: body.length > maxChars,
    };
  }
}

function formatAddress(a: { name?: string; address?: string } | undefined): string {
  if (!a) return "";
  return a.name ? `${a.name} <${a.address ?? ""}>` : (a.address ?? "");
}

function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
