const enc = new TextEncoder();

export type Draft = {
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
};

function base64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Removes CR, LF and other control characters so a value cannot add headers. */
function oneLine(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

/** RFC 2047 B-encoding, split on character boundaries so each encoded word stays short. */
function encodeWord(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words: string[] = [];
  let chunk = "";
  for (const ch of s) {
    if (enc.encode(chunk + ch).length > 42) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${base64(enc.encode(w))}?=`).join("\r\n ");
}

/**
 * Formats "address" or "Name <address>" for a header.
 * Throws if the address part is not a plain ASCII mailbox.
 */
function formatMailbox(input: string): string {
  const value = oneLine(input);
  const m = /^(.*)<([^<>]*)>$/.exec(value);
  const address = (m ? m[2] : value).trim();
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/.test(address)) {
    throw new Error(`Invalid email address: ${value}`);
  }
  const name = m ? m[1].trim().replace(/^"(.*)"$/, "$1") : "";
  if (!name) return address;
  const encoded = /^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, "\\$&")}"` : encodeWord(name);
  return `${encoded} <${address}>`;
}

/** Builds a plain-text UTF-8 message. It is only ever stored as a draft, never sent. */
export function buildMessage(d: Draft): string {
  const domain = /@([A-Za-z0-9.-]+)/.exec(d.from)?.[1] ?? "localhost";
  const headers = [
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `From: ${formatMailbox(d.from)}`,
    `To: ${d.to.map(formatMailbox).join(",\r\n ")}`,
    ...(d.cc.length ? [`Cc: ${d.cc.map(formatMailbox).join(",\r\n ")}`] : []),
    `Subject: ${encodeWord(oneLine(d.subject))}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    ...(d.inReplyTo ? [`In-Reply-To: ${oneLine(d.inReplyTo)}`] : []),
    ...(d.references ? [`References: ${oneLine(d.references).split(/\s+/).join("\r\n ")}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ];
  const body = base64(enc.encode(d.body.replace(/\r?\n/g, "\r\n")));
  return `${headers.join("\r\n")}\r\n\r\n${(body.match(/.{1,76}/g) ?? []).join("\r\n")}\r\n`;
}
