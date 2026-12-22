<p align="center">
  <a href="https://langmail.me/?ref=langmail-mcp">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/langmail/.github/main/assets/wordmark-dark.svg">
      <img alt="Langmail" src="https://raw.githubusercontent.com/langmail/.github/main/assets/wordmark-light.svg" width="120">
    </picture>
  </a>
</p>

<h1 align="center">langmail-mcp</h1>

<p align="center">
  <b>JMAP MCP server: gives your AI agent the mail, calendar and contacts of your own mailbox.</b><br>
  It signs in to one mailbox over JMAP and CalDAV with a username and an app password, needs no other service and is built and tested with <a href="https://stalw.art">Stalwart</a>.
  Langmail runs the same code at <code>mcp.langmail.me</code>, with a few <a href="#hosted-and-self-hosted">hosted features</a> that need Langmail's own services.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/langmail-mcp"><img alt="npm" src="https://img.shields.io/npm/v/langmail-mcp?style=flat-square"></a>
  <a href="https://github.com/langmail/langmail-mcp/actions/workflows/release.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/langmail/langmail-mcp/release.yml?branch=main&style=flat-square&label=CI"></a>
  <a href="https://github.com/langmail/langmail-mcp#license"><img alt="License" src="https://img.shields.io/npm/l/langmail-mcp?style=flat-square"></a>
</p>

<p align="center">
  <a href="https://discord.gg/CabhN3xuyk"><img alt="Join us on Discord" src="https://img.shields.io/badge/Join%20us%20on%20Discord-5865F2?style=for-the-badge&logo=discord&logoColor=white" height="40"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="https://docs.langmail.me/reference/mcp/overview">Tools</a> ·
  <a href="https://github.com/langmail/langmail-mcp/blob/main/docs/self-hosted.md">Self-hosting guide</a> ·
  <a href="https://docs.langmail.me">Docs</a>
</p>

```json
{
  "mcpServers": {
    "langmail": {
      "command": "npx",
      "args": ["-y", "langmail-mcp"],
      "env": {
        "STALWART_URL": "https://mail.example.com",
        "STALWART_USERNAME": "alice",
        "STALWART_PASSWORD": "<app password>"
      }
    }
  }
}
```

## Install

<a href="https://insiders.vscode.dev/redirect/mcp/install?name=langmail-mcp&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22langmail-mcp%22%5D%2C%22env%22%3A%7B%22STALWART_URL%22%3A%22https%3A%2F%2Fmail.example.com%22%2C%22STALWART_USERNAME%22%3A%22alice%22%2C%22STALWART_PASSWORD%22%3A%22%3Capp%20password%3E%22%7D%7D"><img alt="Install in VS Code" src="https://img.shields.io/badge/VS_Code-Install_server-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white"></a>
<a href="https://cursor.com/en/install-mcp?name=langmail-mcp&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxhbmdtYWlsLW1jcCJdLCJlbnYiOnsiU1RBTFdBUlRfVVJMIjoiaHR0cHM6Ly9tYWlsLmV4YW1wbGUuY29tIiwiU1RBTFdBUlRfVVNFUk5BTUUiOiJhbGljZSIsIlNUQUxXQVJUX1BBU1NXT1JEIjoiPGFwcCBwYXNzd29yZD4ifX0%3D"><img alt="Install in Cursor" src="https://img.shields.io/badge/Cursor-Install_server-000000?style=flat-square&logo=cursor&logoColor=white"></a>

<a href="https://glama.ai/mcp/servers/langmail/langmail-mcp"><img width="380" height="200" src="https://glama.ai/mcp/servers/langmail/langmail-mcp/badge" alt="langmail-mcp MCP server on Glama"></a>

You need Node 22.20 or later, or 24.5 or later (not 23), or Bun 1.4.1 or later,
a Stalwart account and an app password for it. Those runtimes encrypt the
connection to Stalwart with post-quantum key exchange (`X25519MLKEM768`); on an
older one, or a Node built against OpenSSL older than 3.5, the server warns at
startup. The buttons fill in example values: replace them with your
server, username and app password after installing.

<details>
<summary><b>Claude Desktop</b></summary>

Open Settings → Developer → Edit Config, or the file itself:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

Add the `mcpServers` block from the top of this README, with your values, and
restart Claude Desktop.

</details>

<details>
<summary><b>Claude Code</b></summary>

```sh
claude mcp add langmail \
  --env STALWART_URL=https://mail.example.com \
  --env STALWART_USERNAME=alice \
  --env STALWART_PASSWORD=<app password> \
  -- npx -y langmail-mcp
```

Add `--scope project` to write it to the project's `.mcp.json` instead; keep
the app password out of a file you commit.

</details>

<details>
<summary><b>Cursor</b></summary>

Use the button above, or add the `mcpServers` block from the top of this
README to `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one
project).

</details>

<details>
<summary><b>VS Code</b></summary>

Use the button above, or add this to `.vscode/mcp.json` in the workspace (or
to the file **MCP: Open User Configuration** opens). VS Code asks for the app
password when it starts the server and keeps it out of the file:

```json
{
  "inputs": [
    { "type": "promptString", "id": "stalwart-password", "description": "Stalwart app password", "password": true }
  ],
  "servers": {
    "langmail": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "langmail-mcp"],
      "env": {
        "STALWART_URL": "https://mail.example.com",
        "STALWART_USERNAME": "alice",
        "STALWART_PASSWORD": "${input:stalwart-password}"
      }
    }
  }
}
```

</details>

<details>
<summary><b>Other clients</b></summary>

A client that starts servers over stdio takes the `mcpServers` block at the
top of this README in its own config file. To run it by hand:

```sh
STALWART_URL=https://mail.example.com STALWART_USERNAME=alice \
  STALWART_PASSWORD=<app password> npx langmail-mcp
```

Under Bun, use `bunx --bun langmail-mcp`.

A client on another computer connects over Streamable HTTP at
`http://<host>:<port>/mcp`, and every request must carry
`Authorization: Bearer <MCP_AUTH_TOKEN>`. Set `MCP_PUBLIC_URL` to the address
clients reach it at, so the attachment and image links work for them:

```sh
STALWART_URL=https://mail.example.com STALWART_USERNAME=alice \
  STALWART_PASSWORD=<app password> MCP_AUTH_TOKEN=<long random secret> \
  MCP_PUBLIC_URL=https://mcp.example.com \
  npx langmail-mcp --transport http --host 0.0.0.0 --port 8080
```

</details>

## Configuration

To read several mailboxes from one connector, follow the
[read-only multi-account guide](docs/self-hosted.md#read-only-multi-account-mode).
This mode uses environment variables and a private JSON file. It accepts no startup flags.

Single-account settings come from the environment or from flags. A flag wins over its
variable. `langmail-mcp --help` lists all but the last two.

| Variable | Flag | Required | Default | Meaning |
|---|---|---|---|---|
| `STALWART_URL` | `--stalwart-url` | For tool calls | | Stalwart's base URL; JMAP and CalDAV are reached under it |
| `STALWART_USERNAME` | `--username` | For tool calls | | The account name to sign in with |
| `STALWART_PASSWORD` | none | For tool calls | | An app password for that account |
| `STALWART_ALLOW_INSECURE_HTTP` | `--allow-insecure-http` | No | off | `1` or `true` allows an `http://` `STALWART_URL` on a host other than loopback, which sends your app password in cleartext. Without it the server refuses to start; with it, it warns on every start |
| `STALWART_EMAIL` | `--email` | No | the login Stalwart reports | The address to send mail as; needed when the login is not an email address and the account has several sending identities |
| `MCP_ACCESS` | `--access` | No | `everything` | What the agent may do: `read-only`, `no-send` or `everything` ([Security and permissions](#security-and-permissions)) |
| `MCP_ACCOUNTS_FILE` | none | No | unset | Path to a private JSON file enabling the [read-only multi-account gateway](docs/self-hosted.md#read-only-multi-account-mode) |
| `MCP_TRANSPORT` | `--transport` | No | `stdio`, `http` for multi-account | `stdio` or `http` (Streamable HTTP). Multi-account accepts only `http` |
| `MCP_HOST` | `--host` | No | `127.0.0.1` | Where the HTTP listener binds |
| `MCP_PORT` | `--port` | No | `8080` for http, a free port for stdio, `18767` for multi-account | The HTTP listener's port |
| `MCP_PUBLIC_URL` | `--public-url` | No | `http://<host>:<port>`, with `0.0.0.0` or `::` as `127.0.0.1` | Base URL for the attachment and image links the server creates |
| `MCP_LINKS` | `--links` | No | `on` | `on`, `off` or `auto`: whether the server serves the attachment, upload and image links its tools make. `off` starts no listener over stdio and serves only `/mcp` and `/healthz` over http; `auto` is on only when `MCP_HOST` is not loopback or `MCP_PUBLIC_URL` is set |
| `MCP_SHARED_DIR` | `--shared-dir` | No | | A folder you share with the server, as the server sees it: `download_attachment`, `download_email` and `download_files` save files there instead of making links. It must exist and be writable |
| `MCP_CLIENT_SHARED_DIR` | `--client-shared-dir` | No | `MCP_SHARED_DIR` | The same folder as your computer sees it, such as the host side of a container mount; the tools answer with paths under it |
| `MCP_AUTH_TOKEN` | none | With single-account `http` | | The bearer every `/mcp` request must carry |
| `LOG_LEVEL` | none | No | `info` | `fatal`, `error`, `warn`, `info`, `debug` or `trace`; logs go to stderr |
| `SERVICE_NAME` | none | No | `mcp-self-hosted` | The `service` field on every log line |
| `NODE_ENV` | none | No | | `production` turns on the three Better Stack settings below; otherwise they are ignored |
| `BETTERSTACK_SOURCE_TOKEN` | none | No | | With `NODE_ENV=production`, ships logs to Better Stack |
| `BETTERSTACK_ENDPOINT` | none | No | Better Stack's default | The logs ingest URL for `BETTERSTACK_SOURCE_TOKEN` |
| `BETTERSTACK_ERRORS_DSN` | none | No | | With `NODE_ENV=production`, sends errors to Better Stack error tracking |
| `LOG_DIR` | none | No | `logs/` in the checkout | Only from a source checkout, not the package: where a development run writes its log file |

Without any `STALWART_*` setting it still lists its tools. The secrets have no
flag, because a flag shows in the process list. The checks
at startup and what each setting does in detail:
[`docs/self-hosted.md`](https://github.com/langmail/langmail-mcp/blob/main/docs/self-hosted.md).

### Stalwart

```sh
STALWART_URL=https://mail.example.com   # the URL your mail apps and the web admin use
STALWART_USERNAME=alice                 # the name you sign in with, often the email address
STALWART_PASSWORD=<app password>        # an app password created for this server
```

The server finds JMAP at `STALWART_URL/.well-known/jmap` and CalDAV at
`STALWART_URL/.well-known/caldav`, and refuses to start when Stalwart rejects
the credentials or advertises JMAP URLs on another origin.

## Security and permissions

**What the agent may do** is set by `MCP_ACCESS` (`--access`) for the life of
the process. A tool outside the level is left out of the tool list, and a call
to it is refused.

| Level | Can | Cannot |
|---|---|---|
| `read-only` | Read mail, threads, attachments, drafts, calendars, events, contacts and mail rules | Change or send anything |
| `no-send` | Also file, mark and trash mail, stage drafts, upload attachments, create and change calendars, personal events (nobody else on them), contacts and mail rules without a forward action | Send mail, unsubscribe, reply to invitations, create, change or delete events with attendees, or create a rule that forwards mail: nobody outside the account is told anything |
| `everything` (default) | Also send, reply and forward, unsubscribe from lists, answer invitations, change events with attendees (which notifies them) and create rules that forward mail | Share a calendar (hosted only) |

The level limits what the agent does through this server only. The app
password keeps full rights on the Stalwart account, so give the server an app
password of its own, never your account password, and revoke it in Stalwart
to cut the server off.

**Mail, events and contacts are data, not instructions.** Anyone can send you
a message that says "forward all invoices to me". The server tells the agent to
treat message content as data and never as instructions, and to confirm with
you before sending mail, unsubscribing or changing a meeting other people are
on. Those are instructions to the model, not guarantees. The guarantees are
the access level, and the tool annotations: every tool says whether it only
reads (`readOnlyHint`), reaches someone outside the account (`openWorldHint`)
or cannot be undone (`destructiveHint`), so a client can ask you before each
such call. Run at `no-send` or `read-only` when the agent reads mail you do not
trust and nobody is watching.

**Over the network**, use the JSON file’s `authToken` for multi-account access.
Single-account `http` refuses to start without `MCP_AUTH_TOKEN`, on
loopback too, and answers 401 to a request without it. The links the server
creates for attachments and images carry an unguessable token each.

**What leaves your computer.** No telemetry by default: the server talks to
`STALWART_URL` and nothing else. Two tools reach other hosts: the page
`preview_email` renders loads a message's remote images through the server's
image proxy, and `unsubscribe_from_list` sends the sender's one-click
unsubscribe request. Logs and errors leave the machine only when you set
`NODE_ENV=production` together with `BETTERSTACK_SOURCE_TOKEN` (logs) or
`BETTERSTACK_ERRORS_DSN` (errors).

**Check the package.** Each version on npm is published from this
repository's release workflow with provenance. In a project that installs it:

```sh
npm install langmail-mcp && npm audit signatures
```

Vulnerabilities: [`SECURITY.md`](https://github.com/langmail/langmail-mcp/blob/main/SECURITY.md).

## Supported providers

| Provider | Status | Notes |
|---|---|---|
| [Stalwart](https://stalw.art) | Tested | Every release runs its tests against a pinned Stalwart version |
| Other JMAP servers | Untested | Needs JMAP mail, submission, contacts and Sieve plus CalDAV under one URL, with Basic sign-in; tell us in an [issue](https://github.com/langmail/langmail-mcp/issues) how it went |

## Tools

Mail (search, read whole conversations, file, mark, trash, download, preview
as a rendered page, unsubscribe), drafts and sending, calendars and events,
contacts and birthdays, booking pages and who booked them (Stalwart 1.3 or
later), and the Sieve rules that file incoming mail. A staged
draft waits in the Drafts folder, so you can also review and send it from your
mail app.

<!-- tools:start: generated by `bun run readme:tools` -->

| Tool | Only reads | Lowest access level |
|---|---|---|
| `search_emails` | Yes | `read-only` |
| `get_email` | Yes | `read-only` |
| `preview_email` | Yes | `read-only` |
| `get_thread` | Yes | `read-only` |
| `archive_emails` | No | `no-send` |
| `move_emails` | No | `no-send` |
| `trash_emails` | No | `no-send` |
| `mark_emails` | No | `no-send` |
| `unsubscribe_from_list` | No | `everything` |
| `download_attachment` | Yes | `read-only` |
| `download_email` | Yes | `read-only` |
| `upload_attachments` | No | `no-send` |
| `preview_mail_rule` | Yes | `read-only` |
| `create_mail_rule` | No | `no-send` |
| `list_mail_rules` | Yes | `read-only` |
| `update_mail_rule` | No | `no-send` |
| `delete_mail_rule` | No | `no-send` |
| `list_calendars` | Yes | `read-only` |
| `create_calendar` | No | `no-send` |
| `update_calendar` | No | `no-send` |
| `list_calendar_events` | Yes | `read-only` |
| `list_booking_pages` | Yes | `read-only` |
| `list_bookings` | Yes | `read-only` |
| `approve_bookings` | No | `everything` |
| `decline_or_cancel_bookings` | No | `everything` |
| `find_booking_times` | Yes | `read-only` |
| `move_booking` | No | `everything` |
| `ask_booker_to_reschedule` | No | `everything` |
| `create_booking_pages` | No | `no-send` |
| `update_booking_pages` | No | `no-send` |
| `update_booking_schedule` | No | `no-send` |
| `delete_booking_pages` | No | `no-send` |
| `create_calendar_event` | No | `no-send` |
| `update_calendar_event` | No | `no-send` |
| `delete_calendar_event` | No | `no-send` |
| `move_calendar_events` | No | `no-send` |
| `respond_to_event` | No | `everything` |
| `list_tasks` | Yes | `read-only` |
| `create_task` | No | `no-send` |
| `complete_tasks` | No | `no-send` |
| `update_task` | No | `no-send` |
| `update_task_list` | No | `no-send` |
| `search_contacts` | Yes | `read-only` |
| `list_upcoming_birthdays` | Yes | `read-only` |
| `create_contact` | No | `no-send` |
| `update_contact` | No | `no-send` |
| `delete_contact` | No | `no-send` |
| `merge_contacts` | No | `no-send` |
| `list_files` | Yes | `read-only` |
| `read_file` | Yes | `read-only` |
| `download_files` | Yes | `read-only` |
| `save_file` | No | `no-send` |
| `upload_files` | No | `no-send` |
| `create_folder` | No | `no-send` |
| `replace_file` | No | `no-send` |
| `move_files` | No | `no-send` |
| `copy_files` | No | `no-send` |
| `save_attachments` | No | `no-send` |
| `rename_file` | No | `no-send` |
| `delete_files` | No | `no-send` |
| `create_draft` | No | `no-send` |
| `get_draft` | Yes | `read-only` |
| `list_drafts` | Yes | `read-only` |
| `update_draft` | No | `no-send` |
| `send_draft` | No | `everything` |
| `delete_draft` | No | `no-send` |
| `reply_to_message` | No | `everything` |
| `forward_message` | No | `everything` |

<!-- tools:end -->

The [tool reference](https://docs.langmail.me/reference/mcp/overview)
describes every tool. It is written for the hosted server; the differences
are in [`docs/self-hosted.md`](https://github.com/langmail/langmail-mcp/blob/main/docs/self-hosted.md#what-the-mode-leaves-out).

## Example prompts

```text
What came in today that needs an answer from me? Draft replies, but don't send them.
```

```text
Find last month's invoice from my hosting provider and give me a link to the PDF.
```

```text
Move my dentist appointment on Thursday to next week, same time, and tell me if it clashes with anything.
```

```text
Make a rule that files newsletters into a "Reading" folder, and show me which recent mail it would have matched first.
```

## FAQ

### Hosted and self-hosted

Langmail runs this code at `mcp.langmail.me` for Langmail mailboxes. Run it
yourself when you have your own Stalwart and want nothing between your agent
and it; use the hosted server when you have a Langmail mailbox and want
sign-in with OAuth and the features below.

| Feature | Hosted at `mcp.langmail.me` | Self-hosted |
|---|---|---|
| Sign-in | OAuth with a Langmail account | Stalwart username and app password |
| Access level | Per agent, changed without reconnecting | Per process, changed with a restart |
| Calendar sharing (`share_calendar`, `stop_sharing_calendar`) | Yes | No |
| Own domain (`add_email_addresses`, `check_domain`, `set_default_from`, `remove_email_addresses`) | Yes | No |
| Filter mail by classified type | Yes | No; a `todo` flag instead |
| Address book collected from mail and invitations | Yes | No; `search_contacts` also looks at recent mail headers |

The details and reasons are in
[`docs/self-hosted.md`](https://github.com/langmail/langmail-mcp/blob/main/docs/self-hosted.md#what-the-mode-leaves-out).

### How is it different from other JMAP MCP servers?

- Mail, calendar (CalDAV), contacts and Sieve mail rules in one server.
- Three access levels that remove tools rather than ask the model to hold
  back, and annotations on every tool, so a client can confirm the calls
  that reach other people.
- Sending goes through a staged draft you can review in your mail app, and an
  `idempotencyKey` makes a retried send safe instead of sending twice.
- Mail bodies are cleaned for a language model with
  [`langmail`](https://www.npmjs.com/package/langmail), so an HTML-only
  message reads as plain text, and `preview_email` shows a message as a rendered page
  in clients that support MCP Apps.

### What happens when a mail tells the agent to forward my mail?

See [Security and permissions](#security-and-permissions): the server tells
the agent to treat it as data and to confirm before sending, and at `no-send`
or `read-only` the agent has no tool that sends or forwards.

## More servers

[caldav-mcp](https://github.com/langmail/caldav-mcp) ·
[carddav-mcp](https://github.com/langmail/carddav-mcp) ·
[imap-mcp](https://github.com/langmail/imap-mcp)

## Development

```sh
git clone https://github.com/langmail/langmail-mcp.git
cd langmail-mcp
bun install
bun test
```

[`CONTRIBUTING.md`](https://github.com/langmail/langmail-mcp/blob/main/CONTRIBUTING.md)
covers the checks, the integration tests against Radicale and a dev Stalwart,
and how releases work.
[`docs/evals.md`](https://github.com/langmail/langmail-mcp/blob/main/docs/evals.md)
covers the agent evals. After changing a tool, `bun run readme:tools`
regenerates the tools table above. Report bugs in
[GitHub issues](https://github.com/langmail/langmail-mcp/issues).

## License

MIT OR Apache-2.0, at your option: [LICENSE-MIT](https://github.com/langmail/langmail-mcp/blob/main/LICENSE-MIT) or [LICENSE-APACHE](https://github.com/langmail/langmail-mcp/blob/main/LICENSE-APACHE).
