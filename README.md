# icloud-mail-mcp

An [MCP](https://modelcontextprotocol.io) server for iCloud Mail that runs on your own Cloudflare Workers account. It reads mail and saves drafts, and it cannot send. It lets remote-connector clients such as Claude (claude.ai, Claude Desktop, Claude Duet) search and read your iCloud Mail and save reply drafts, including custom-domain addresses and aliases.

Apple offers no official iCloud Mail connector and no OAuth for third-party mail access, so this server talks IMAP to `imap.mail.me.com` with an app-specific password and puts its own OAuth in front of itself.

## Tools

| Tool | What it does |
|---|---|
| `list_folders` | Lists mailbox folders |
| `search_messages` | Searches by text, sender, recipient, subject, date range or unread status, newest first. Non-ASCII queries (for example Japanese) work |
| `get_message` | Reads one message by uid: headers, plain-text body, attachment names |
| `save_draft` | Saves a plain-text draft (new message or threaded reply) to the Drafts folder. You review and send it from your mail app |

The limits are enforced by what the code sends, not by a flag. The only IMAP commands issued are `LOGIN`, `LIST`, `EXAMINE`, `UID SEARCH`, `UID FETCH ... BODY.PEEK`, `APPEND` to `Drafts` and `LOGOUT`. There is no SMTP code, so nothing can be sent. Existing messages cannot be deleted, moved or flagged, and reading a message does not mark it as read.

## Deploy

You need a Cloudflare account (the free plan is enough for personal use), [Bun](https://bun.sh) or Node, and an Apple Account with two-factor authentication.

1. Create an app-specific password at [account.apple.com](https://account.apple.com) under Sign-In and Security. Do not use your Apple Account password.
2. Find your iCloud Mail primary address (the `@icloud.com` one). In iCloud Mail on the web, open Settings, then Account. Custom-domain addresses and aliases are delivered to the same mailbox, so one login covers all of them.
3. Install and deploy:

   ```sh
   git clone https://github.com/<you>/icloud-mail-mcp
   cd icloud-mail-mcp
   bun install
   wrangler login
   wrangler deploy
   ```

   The first deploy creates the OAuth KV namespace in your account and writes its id into `wrangler.jsonc`. Do not commit that id if you publish a fork.

4. Set the secrets:

   ```sh
   cp .dev.vars.example .dev.vars   # edit the three values
   wrangler secret bulk .dev.vars
   ```

5. Add the connector in your client with the address `https://icloud-mail-mcp.<your-subdomain>.workers.dev/mcp`. A page titled "iCloud Mail (read and draft)" opens. Enter `AUTH_PASSWORD` and press Allow.

   Right after the first deploy, requests can fail for a minute or two (for example `error code: 1104`). Wait and retry.

Local development: `wrangler dev` reads `.dev.vars`. The IMAP login uses the primary `@icloud.com` address. If you get `AUTHENTICATIONFAILED`, restart `wrangler dev` after editing `.dev.vars`; it does not reload that file.

## Security model

- Your app-specific password lives only in your Worker's secrets. There is no shared hosted instance, and you should not run one for other people, because it would hold their mail credentials.
- Access to `/mcp` needs an OAuth token. The authorize page asks for a fixed password (`AUTH_PASSWORD`) compared in constant time, with a 1.5 second delay after a wrong guess. Use a long random value.
- The page shows which client and which redirect host is asking. Check it before you type the password.
- Dynamic client registration is open, as MCP clients expect, so anyone who knows your URL can register a client. They still cannot get a token without the password.
- There is no rate limit beyond the delay. If you want one, add Cloudflare rate limiting rules on `/authorize`.
- Email bodies are third-party text. A message can contain instructions aimed at your AI assistant (prompt injection). In your client, keep `get_message` and `save_draft` on "needs approval", do not let it act on instructions found inside mail, and check the recipients of a draft before you send it.

## Limitations

- One mailbox, one user.
- Folder names are passed to IMAP as returned by `list_folders`. Non-ASCII folder names appear in IMAP's modified UTF-7 form.
- Attachments are listed, not returned, and drafts cannot carry attachments.
- HTML-only messages are converted to text with a simple tag stripper.

## Development

```sh
bun install
bun run typecheck
wrangler dev
```

## License

MIT
