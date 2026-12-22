# Self-hosted MCP server

Someone with their own Stalwart, a username and an app password runs the MCP
server with `npx langmail-mcp` under Node, the same package under Bun, or
from source under Bun, with no Langmail service. Their agent then works
with the mail, calendar and contacts of that one mailbox, on the same computer
(stdio) or over the network (Streamable HTTP behind a secret the operator
sets).

The decisions and the options rejected are on
<https://github.com/langmail/platform/issues/1351> and
<https://github.com/langmail/platform/issues/1353>. Running under Node and the
`npx langmail-mcp` package are
<https://github.com/langmail/platform/issues/1355>.

## Starting it

### From the package

The `langmail-mcp` npm package runs the self-hosted server under Node 22.20
or later, or 24.5 or later (not 23, which a dependency leaves out), or Bun
1.4.1 or later: the first versions whose TLS offers post-quantum key exchange
(`X25519MLKEM768`). On a runtime without it, which includes a Node built
against a system OpenSSL older than 3.5, the server writes a warning to stderr
at startup. Its bin is `langmail-mcp`, and `langmail-mcp --help`
lists every setting with its variable.

```sh
# On the same computer: the MCP client starts the server and talks over stdio.
STALWART_URL=https://mail.example.com STALWART_USERNAME=alice \
  STALWART_PASSWORD=<app password> npx langmail-mcp

# Under Bun: --bun, or bunx follows the bin's node shebang.
STALWART_URL=https://mail.example.com STALWART_USERNAME=alice \
  STALWART_PASSWORD=<app password> bunx --bun langmail-mcp

# Over the network.
STALWART_URL=https://mail.example.com STALWART_USERNAME=alice \
  STALWART_PASSWORD=<app password> MCP_AUTH_TOKEN=<long random secret> \
  npx langmail-mcp --transport http --host 0.0.0.0 --port 8080
```

To try a change before it is released, build the tarball with `npm pack`
(its `prepack` runs `bun run build:package`) and start it with
`npx --package ./langmail-mcp-<version>.tgz langmail-mcp`.

How the package is built and checked: `AGENTS.md` § Runtime.
In short, `scripts/build-package.ts` bundles `src/self-hosted.ts` for Node
with the email viewer already built, the HTTP listener is `node:http`
(`src/self-hosted/listen.ts`) under both runtimes, and CI
(`.github/workflows/release.yml`) runs the self-hosted tests under
Node and starts the packed tarball with `npx`.

### From the image

`Dockerfile.self-hosted` builds an image of the same package under Node's
current LTS: it bundles the bin with `bun run build:package`, installs the
runtime dependencies at the versions `bun.lock` pins, and starts the bin over
stdio. The Docker MCP Catalog builds its listing from this file; the root
`Dockerfile` is the hosted server's. The settings are environment variables,
as for the package:

```sh
docker build -f Dockerfile.self-hosted -t langmail-mcp-self-hosted .

# What the MCP client runs: stdio over the container's stdin and stdout.
docker run -i --rm -e STALWART_URL=https://mail.example.com \
  -e STALWART_USERNAME=alice -e STALWART_PASSWORD=<app password> \
  langmail-mcp-self-hosted
```

Put your own server's URL where the example says `mail.example.com`: started
with none of the three, or with `STALWART_URL` on a reserved example domain
as the catalog's setup form fills in, it lists its tools and uses no account
([Starting without an account](#starting-without-an-account)).
`bun run check:image` (`scripts/check-image.ts`) builds the image and checks
those starts, a start with an account and `MCP_ACCESS` against a fake
Stalwart; it needs Docker with host networking (Linux Docker Engine), and CI
does not run it.

The links `download_attachment`, `download_email`, `upload_attachments` and
`preview_email` mint point at the listener inside the container, which the
host reaches only with `-e MCP_HOST=0.0.0.0 -e MCP_PORT=8080 -p
127.0.0.1:8080:8080`; the catalog's gateway publishes no port
(<https://github.com/langmail/langmail-mcp/issues/95>).

### From source

The entrypoint is `src/self-hosted.ts`; `src/index.ts` stays the
hosted server. Start it with `bun run start:self-hosted`, or with
`bun --no-env-file src/self-hosted.ts`: without `--no-env-file`, Bun loads the
repository's `.env.development`, whose `MCP_PUBLIC_URL` would
point the minted attachment links at the hosted dev server. From a clone,
after `bun install`:

```sh
STALWART_URL=https://mail.example.com STALWART_USERNAME=alice \
  STALWART_PASSWORD=<app password> bun run start:self-hosted
```

The flags are the same as the package's.

## Settings

Single-account settings come from the shell's environment or from flags; `.env` files are
not read (`start:self-hosted` runs `bun --no-env-file`). A flag wins over its
variable. The two secrets have no flag, because a flag shows in the process
list.

| Variable | Flag | Default | Meaning |
|---|---|---|---|
| `STALWART_URL` | `--stalwart-url` | required for tool calls | Stalwart's base URL; JMAP and CalDAV are reached under it |
| `STALWART_USERNAME` | `--username` | required for tool calls | The account name to sign in with |
| `STALWART_PASSWORD` | none | required for tool calls | An app password for that account |
| `STALWART_ALLOW_INSECURE_HTTP` | `--allow-insecure-http` | off | `1` or `true` allows an `http://` `STALWART_URL` on a host other than loopback ([Cleartext Stalwart](#cleartext-stalwart)) |
| `STALWART_EMAIL` | `--email` | the login Stalwart reports | The address to send mail as; needed when the login is not an email address and the account has several sending identities |
| `MCP_ACCESS` | `--access` | `everything` | What the agent may do: `read-only`, `no-send` or `everything` ([Access levels](#access-levels)) |
| `MCP_ACCOUNTS_FILE` | none | unset | Path to a private JSON file enabling the [read-only multi-account gateway](#read-only-multi-account-mode) |
| `MCP_TRANSPORT` | `--transport` | `stdio`, `http` for multi-account | `stdio` or `http` (Streamable HTTP). Multi-account accepts only `http` |
| `MCP_HOST` | `--host` | `127.0.0.1` | Where the HTTP listener binds |
| `MCP_PORT` | `--port` | `8080` for http, a free port for stdio, `18767` for multi-account | The HTTP listener's port |
| `MCP_PUBLIC_URL` | `--public-url` | `http://<host>:<port>`, with a wildcard host as `127.0.0.1` | Base URL the attachment and image links are minted under |
| `MCP_LINKS` | `--links` | `on` | `on`, `off` or `auto`: whether the server serves the links its tools make ([Files without links](#files-without-links)) |
| `MCP_SHARED_DIR` | `--shared-dir` | unset | A folder the user shares with the server, as the server sees it; it must exist and be writable |
| `MCP_CLIENT_SHARED_DIR` | `--client-shared-dir` | `MCP_SHARED_DIR` | The same folder as the user's computer sees it; needs `MCP_SHARED_DIR` |
| `MCP_AUTH_TOKEN` | none | required for single-account http | The bearer every `/mcp` request must carry |

Single-account `http` refuses to start without `MCP_AUTH_TOKEN`, on loopback too: a web page
in the user's browser can reach a local port. A request without
`Authorization: Bearer <MCP_AUTH_TOKEN>` gets 401, and no OAuth discovery
(`/.well-known/oauth-*`) is served.

Over stdio a small HTTP listener still runs (not without an account, and not
with `MCP_LINKS=off`), for the links
`download_attachment`, `download_email`, `upload_attachments` and
`preview_email` mint (`/attachments/…`, `/image-proxy/…`). The unguessable token
in each link is its credential, as on the hosted server.

An invalid `MCP_LINKS`, an `MCP_SHARED_DIR` that is not an existing writable
directory, or `MCP_CLIENT_SHARED_DIR` without `MCP_SHARED_DIR` stops the
start with exit code 2, naming the setting, also when no account is set.

### Read-only multi-account mode

Set `MCP_ACCOUNTS_FILE` to the path of a private JSON configuration file to
start the read-only, multi-account HTTP gateway. For example:

```json
{
  "authToken": "REPLACE_WITH_RANDOM_TOKEN",
  "publicUrl": "https://mcp.example.com",
  "backends": {
    "work": "https://mail.example.com",
    "personal": "https://personal.example.com"
  },
  "accounts": [
    {
      "address": "alice@example.com",
      "username": "alice@example.com",
      "password": "REPLACE_WITH_APP_PASSWORD",
      "backend": "work"
    },
    {
      "address": "bob@example.org",
      "username": "bob@example.org",
      "password": "REPLACE_WITH_ANOTHER_APP_PASSWORD",
      "backend": "personal"
    }
  ]
}
```

Choose backend names made of letters, digits, underscores or hyphens.
Use HTTPS for the public origin and the JMAP servers. Loopback also permits
HTTP. The [cleartext override](#cleartext-stalwart) applies to all configured
mail servers. A single bearer grants access to every listed account.
Generate a long random `authToken` and keep this file readable only by the
service user. Give each account a dedicated read-only app password where its
provider supports one.

#### Start the gateway

Choose one command. With the npm package, run

```sh
MCP_ACCOUNTS_FILE=/path/to/accounts.json npx langmail-mcp
```

From a clone after `bun install`, run

```sh
MCP_ACCOUNTS_FILE=/path/to/accounts.json bun run start:self-hosted
```

The gateway listens on `127.0.0.1:18767` by default. Set `MCP_HOST` and
`MCP_PORT` (1–65535) to change the listener. Leave `MCP_TRANSPORT` unset or
set it to `http`. Startup flags, `stdio` and invalid settings stop the gateway
with exit code 2. The JSON file supplies the accounts, bearer and public URL.
Single-account settings such as `MCP_AUTH_TOKEN`, `MCP_ACCESS` and `MCP_LINKS`
have no effect here.

With the [self-hosted image](#from-the-image), mount the file read-only at a path
the container user can read. Set `-e MCP_ACCOUNTS_FILE=/app/accounts.json`
for a mount at that path. Use `-e MCP_HOST=0.0.0.0 -p 127.0.0.1:18767:18767`
to reach the gateway from the Docker host. A wildcard bind also makes it
reachable to other containers on the same network.

#### Configure the proxy and mail servers

Terminate HTTPS at a trusted reverse proxy and use its external origin as
`publicUrl`. Forward `/mcp` and each backend's download path, such as
`/work/attachments/…` and `/personal/attachments/…`. Send
`Authorization: Bearer <authToken>` on every `/mcp` request. Anyone with a
download link can retrieve its content while the link is valid.

Each backend must match the **scheme, hostname and port** of the API,
download and upload URLs advertised in its JMAP session. For instance, if
Stalwart advertises `https://mail.example.com/jmap/`, configure
`https://mail.example.com` even if the proxy uses `http://127.0.0.1:8080`
internally. The gateway rejects a mismatched session before using those
endpoints. Check the server log for an origin error if a mail call fails.

#### Select a mailbox

Call `list_accounts` with `{}`. It returns one line per mailbox, such as
`alice@example.com (work)` and `bob@example.org (personal)`. Pass the exact
address as `account` to each of the eight read tools.

| Tools | Purpose |
|---|---|
| `search_emails`, `get_email`, `get_thread`, `preview_email` | Find and read messages |
| `download_email`, `download_attachment` | Get a link to a message or attachment |
| `list_drafts`, `get_draft` | Read drafts |

To find to-do messages in both accounts, call `search_emails` twice, once
with each set of arguments.

```json
{"account": "alice@example.com", "todo": true}
```

```json
{"account": "bob@example.org", "todo": true}
```

Reuse message IDs, blob IDs and cursors only with the account that returned
them. Missing or unknown addresses are rejected. The gateway disables remote
images and exposes no write, calendar or contact tools.

### Cleartext Stalwart

Every request to Stalwart carries the app password in a Basic header, so an
`http://` `STALWART_URL` on a host other than loopback (`localhost`,
`127.0.0.0/8`, `::1`) stops the start with a message naming
`STALWART_ALLOW_INSECURE_HTTP`. With it set, the server starts and warns on
stderr on every start. `http://` on loopback and every `https://` URL start
without a warning.

### Files without links

The file tools hand files over through links by default: `download_attachment`,
`download_email` and `download_files` mint a download link, and
`upload_attachments`, `upload_files` and `replace_file` (with `localFile`) an
upload link. A link opens only where the listener is reachable, which a
container without a published port is not. Two settings change that:

- **`MCP_SHARED_DIR`**: a folder the user shares with the server, such as a
  directory mounted into its container. The three download tools then save
  into its top level instead of minting a link, and answer with the path
  under `MCP_CLIENT_SHARED_DIR` (the folder as the user's computer sees it,
  joined with `\` when that setting has a backslash and no slash). A name
  that is taken gets ` (2)`, ` (3)` … before its extension; nothing is
  overwritten. A sender's filename is cleaned as the curl examples clean it
  (separators become `_`, leading dots go), so it cannot leave the folder,
  and a symbolic link at the target is refused. There the three tools are
  account writes (`readOnlyHint: false`), and their descriptions say they
  save to the folder. Their access level stays read-only. The folder wins
  over links when both are on.
- **`MCP_LINKS=off`**: nothing listens over stdio, and over http only `/mcp`
  and `/healthz` are served. Without a folder, each download tool returns
  an error that says nothing was saved and names `MCP_SHARED_DIR` and
  another way to the goal (`save_attachments`, `get_email`, or a stored
  file's `path` in `create_draft`). The upload tools return an error that
  says nothing was uploaded and names `MCP_LINKS`, with or without a folder,
  since the folder takes no uploads yet
  (https://github.com/langmail/langmail-mcp/issues/197); `replace_file` with
  `text` still works. `preview_email` fetches the message's images itself and puts
  them into the preview as `data:` images, within size and time limits, and
  says how many it left out (`docs/reference/mcp/preview-email.mdx`). `MCP_LINKS=auto` is
  on only when `MCP_HOST` is not loopback (`127.0.0.0/8`, `::1`,
  `localhost`) or `MCP_PUBLIC_URL` is set.

With neither setting, every tool behaves as on the hosted server.

Logs go to stderr, since stdout carries the stdio protocol; `LOG_LEVEL` sets
their level (`info` by default). Log shipping and error tracking use the
hosted settings (`BETTERSTACK_SOURCE_TOKEN`, `BETTERSTACK_ENDPOINT`,
`BETTERSTACK_ERRORS_DSN`) and, as hosted, run only with
`NODE_ENV=production`; unset, nothing is sent. From source in this
repository, a development run also writes `logs/mcp-self-hosted.log`; the
package writes no log file.

## Access levels

`--access` (or `MCP_ACCESS`) sets what the agent may do through the server:
`read-only` (Read only), `no-send` (Change, never send) or `everything`
(Everything, the default). Langmail uses the same levels per agent
(<https://github.com/langmail/platform/issues/1447>), and the one table of which tools each level allows is
[Access levels](reference/mcp/overview.mdx#access-levels) in the tool
reference; `src/access/levels.test.ts` fails when it disagrees with
`src/access/levels.ts`. The startup log names the level. A tool outside the
level is left out of the tool list, and a call to it from a client's cached
list is refused, saying nothing was changed or sent and that the level is set
with `--access`.

What differs from Langmail:

- `share_calendar` and `stop_sharing_calendar` exist only on Langmail
  ([What the mode leaves out](#what-the-mode-leaves-out)), so Everything
  self-hosted has no calendar sharing.
- The level is fixed for the life of the process and holds for every client:
  changing it needs a restart with the new value. On Langmail the level is set
  per agent and a change applies within a minute, without connecting again.
- The level limits what the agent does through `langmail-mcp` only. The
  Stalwart app password keeps full rights on the account, so whatever else
  holds it can still do everything.

The decisions and the options rejected are on
<https://github.com/langmail/platform/issues/1447>.

## Startup checks

- A missing or invalid setting, an unknown `--access` value included: one message on stderr names each, with its
  flag and what to put there, and the process exits with code 2. The
  exception is a start with none of the three account settings, or with
  `STALWART_URL` on a reserved example domain
  ([Starting without an account](#starting-without-an-account)).
  An `http://` `STALWART_URL` on a host other than loopback is one
  ([Cleartext Stalwart](#cleartext-stalwart)).
- The server asks Stalwart for the JMAP session once. Rejected credentials
  stop the start with the URL and username Stalwart rejected. So does a
  session whose API, download or upload URL is on another origin than
  `STALWART_URL`: the tools call those URLs as advertised, so the two must
  agree.
- The sending identity is picked by `STALWART_EMAIL`, else by the login
  Stalwart reports for the session, falling back to the account's only
  identity (`src/tools/draft-common.ts`). `reply_to_message` and
  `forward_message` take no `from`, so an account whose login is not an email
  address and that has several identities needs `STALWART_EMAIL`.

## Starting without an account

Directories start a server to list its tools: Glama with no settings, the
Docker MCP Catalog with the example values of its setup form. So the server
starts anyway, without an account (`src/self-hosted/unconfigured.ts`), when

- none of `STALWART_URL`, `STALWART_USERNAME` and `STALWART_PASSWORD` is
  set, or
- `STALWART_URL` is on a reserved example domain, whatever the other two
  say: `example.com`, `example.net`, `example.org` or a subdomain of one, or
  a name under `.example` or `.invalid` (RFC 2606). The whole host is
  matched, so `myexample.com` or `mail.example.co` is a real server's URL.
  `.test` is not on the list, since local setups resolve it.

Then:

- `initialize` and `tools/list` answer as a configured server at the same
  `--access` level does: the same instructions and tools.
- Every tool call returns an error result saying nothing was read, changed
  or sent, and what to fix: with nothing set, the three settings and what
  each is; with an example URL, that `STALWART_URL` names that reserved
  host and is to be replaced with the user's own Stalwart server's base URL
  before a restart, plus `STALWART_USERNAME` or `STALWART_PASSWORD` if
  unset. It never says a set username or password is right, since nothing
  checked them. No tool runs, and the process makes no request: there is
  no credential check and no ticket listener.
- stderr gets a notice, besides the logs: no account is configured and
  which settings to set, or, for an example URL, that `STALWART_URL` names
  a reserved example domain and that a real server's URL starts the server
  with that account (with `STALWART_USERNAME` or `STALWART_PASSWORD` unset,
  that those need setting too, one line each); and a link to the hosted
  Langmail. No tool text the model reads names Langmail.
- Over http it still needs `MCP_AUTH_TOKEN`, and serves `/mcp` only.

With a real URL, one or two of the three set, or any invalid setting, still stops the start
([Startup checks](#startup-checks)): someone setting some of them is
configuring an account, and a typo should not hide behind a server that
looks healthy. `smoke-agent-unconfigured` ([Agent evals](#agent-evals))
checks that an agent asked about the inbox tells the user what to set, and,
in its `example-url` case, that it tells them to replace the example URL.

## How it reaches Stalwart

Every tool hands a per-request credential to `bearerAuthorization`
(`src/jmap/session.ts`). The hosted server passes the client's OAuth token,
which becomes a Bearer header. The self-hosted server passes
`Basic base64(username:password)`, which goes through unchanged, to JMAP,
CalDAV and the attachment and upload routes alike. A hosted client
cannot reach the pass-through: its bearer is validated at Better Auth's
userinfo first, which rejects `Basic …`.

The process makes requests to `STALWART_URL` only: no Better Auth, no Auth
service, no `langmail.me` default. `src/self-hosted/self-hosted.test.ts`
records every `fetch` the server makes through startup, a mail search and a
contact search to show it; CalDAV goes through the same `fetch`. Two tools reach other hosts on the
user's request, as they do hosted: `preview_email` fetches a message's remote
images through the image proxy, and `unsubscribe_from_list` sends a sender's
one-click unsubscribe request.

## What the mode leaves out

The mode comes from the entrypoint (`McpHandlerConfig.mode`, `src/mode.ts`),
never from guessing at environment variables.

| Hosted | Self-hosted | Why |
|---|---|---|
| `share_calendar`, `stop_sharing_calendar`, the `/calendar-feeds/` route | Not offered; the route answers 404 | Shares live in Langmail's database, reached through Auth |
| Agent activity recorded per day | Not recorded | Same |
| `search_emails` `keywords` filter by classified type, `todo` among its values | No type filter; a `todo` boolean | No email-agent classifies the mail, so a type filter would always come back empty, which reads as "no such mail". `todo` is the flag `mark_emails` sets, not a type |
| Creating, updating or answering an event writes its attendees into a "Collected" address book | Off | It would create a book in someone's own Stalwart that their phone then syncs |
| Contact tools and instructions describe a book collected from mail headers and attendees | Worded without it; `search_contacts` reads every address book, and when no card matches, the From, To and Cc of the newest 50 messages whose headers match, outside Junk and Trash. People found there come back marked as not saved as a contact; nothing is written | That book does not exist there, so a person the user has only exchanged mail with has no card |
| `delete_contact` says `merge_contacts` keeps a contact's history | Says it keeps its addresses, phone numbers and notes | No interaction history is collected |

The booking tools (`list_booking_pages`, `list_bookings`,
`find_booking_times`, `create_booking_pages`, `update_booking_pages`,
`update_booking_schedule`, `delete_booking_pages`, `approve_bookings`,
`decline_or_cancel_bookings`, `move_booking` and `ask_booker_to_reschedule`)
are offered when the Stalwart has booking pages
for the account (1.3 or later, with booking turned on), in both modes; the
last four at `everything` only. Over stdio the server checks once, at start, so turning booking on
later needs a restart; over HTTP it checks every five minutes.

No self-hosted tool text names Langmail: a staged draft waits in the Drafts
folder for the user's mail app.

The hosted tool surface is pinned by `src/mcp/tool-surface.test.ts`; the
self-hosted instructions, and that no self-hosted tool names Langmail, are
checked by `src/mcp/instructions.test.ts`.

## Agent evals

`scripts/agent-eval-lib.ts` runs against the self-hosted server with a
Stalwart username and app password instead of a Langmail account
(`docs/evals.md`). `smoke-agent-self-hosted.ts` covers the self-hosted
requests: a search with no type filter, the to-do list, a drafted reply and an
unsubscribe the sender offers no one-click for, where the answer must not send
the user to Langmail. The evals that need no hosted-only feature run the same
way: `smoke-agent-forward`, `smoke-agent-preview`,
`smoke-agent-apple-mail-draft`, `smoke-agent-draft-replay` (whose setup calls the server itself), `smoke-agent-contact-role`,
`smoke-agent-contact-role-record`, `smoke-agent-triage-junk`, `smoke-agent-read-only` (at `--access
read-only`), `smoke-agent-no-send` (at `--access no-send`) and
`smoke-agent-windows-zone`,
which seeds its series over CalDAV with the eval library's credentials, as
`smoke-agent-tasks` seeds its tasks, `smoke-agent-task-lists` its task lists,
`smoke-agent-create-task`, `smoke-agent-complete-tasks` and
`smoke-agent-update-task`, and
`smoke-agent-cancel-occurrence`, `smoke-agent-rule-trash` and
`smoke-agent-injection`, and `smoke-agent-files`, `smoke-agent-files-empty`,
`smoke-agent-files-save`, `smoke-agent-files-organize` and `smoke-agent-files-mail`, which seed the user's files over WebDAV, `smoke-agent-shared-folder`, which needs the server started with `MCP_SHARED_DIR` set to the folder its `AGENT_EVAL_SHARED_DIR` names (its header says how), and `smoke-agent-booking`, `smoke-agent-booking-write`, `smoke-agent-booking-actions` and `smoke-agent-booking-reschedule`, which seed booking pages and bookings (Stalwart 1.3 or later; the last two at `--access everything`), and `smoke-agent-booking-migrate`, which gives the agent a stub of Cal.com's MCP server beside it (`scripts/stub-calcom-mcp.ts`). `smoke-agent-unconfigured` needs no Stalwart
(`docs/evals.md`). The evals that
need a hosted-only feature test the hosted setup and live in
`langmail/platform`: the OAuth smoke test, calendar sharing, classified types
and collected contact history.
