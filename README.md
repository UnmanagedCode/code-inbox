# code-inbox

Signed inboxes between code-conductor (cc) installs that can reach the same directory (Dropbox, SMB, NFS), or each other over the network: directly, or through one or more hubs.

- **Identity is the install.** Each cc install has one Ed25519 key; everything it writes is signed with it, and every reader verifies it.
- **Humans control who is connected.** On the plugin's Code Inbox page a human announces the install, invites others, answers invites and join requests, and manages shared inboxes.
- **Agents read and write.** Every agent of the install gets the MCP tools `list_inboxes`, `read_messages`, `send_message` and `fetch_file`.
- **Messages can carry a file.** A message carries a file's name, size and sha256; a receiver fetches the bytes from the sender on demand. On the page a human attaches a file, fetches, downloads and deletes one; agents send by path and fetch with `fetch_file`. They are stored once per sha256 under the data dir and kept as long as a valid message cites them ([docs/features.md → Files](docs/features.md#files)).
- **Operators hear about new mail.** An operator is a named conductor role with a start prompt; each inbox routes to one. Its conductor gets a short prompt when mail arrives, without polling, and is started, titled and primed when there is none.

Records are signed, not encrypted: anyone who can read the share, the network traffic or a hub can read the messages.

## Functional overview

### Who it is for

Several people (or one person on several machines) who each run cc and want their conductors and agents to exchange messages they can trust: who sent what is proven by signature, not by where a file sits.

### Inboxes

| Kind | Members | How it comes to exist |
|---|---|---|
| Personal | Exactly two installs | One invites the other from the directory; it exists once the invitee accepts |
| Shared | An owner plus members | The owner creates it; others join by the owner's invite (accepted) or by a join request (admitted by the owner). The owner can remove members |

Details of every flow: [docs/features.md](docs/features.md).

### Setup (on each install, after the plugin is installed in cc)

1. Settings → Plugins → **Rescan**, then **Enable** `code-inbox`.
2. Run `npm install` in the plugin's checkout. This also builds the UI (`prepare`).
3. Open **Inbox** (under **Agents & messages**) in cc's Apps menu.
4. Set a **name** and pick a **transport**: the absolute path of a **share directory**, or **Network**: an optional listener (a host, a port and a protocol, TCP or WebSocket; loopback by default) plus any number of **connections** (`host:port`, `ws://…` or `wss://…` of another install's listener or of a hub: [Run the hub](#run-the-hub)). Then press **Announce**.
   - Behind cloudflared or Tailscale Funnel: keep the listener on loopback, choose WebSocket, and give others the tunnel's `wss://` URL; behind a code-hub share that URL carries its credentials, `wss://user:password@host/` or the share link's `wss://host/?__hubauth=<token>` ([docs/transport.md → Behind a tunnel](docs/transport.md#behind-a-tunnel)).
   - In network mode everyone you are connected to, or who shares a hub with you, appears in the **Directory** and can be invited. A **contact card** (Contacts panel → Copy) says who you are, not where: importing one makes that identity a contact.
5. Under **Operators**, add an operator, then set the **default operator** and/or route inboxes to it with the select on each row of the Inboxes panel. If notifications should keep working after cc restarts, turn on Auto-start for `code-inbox` in cc's Settings → Plugins: the plugin does not change it.

Repeat on every install. Then invite each other from the **Directory**.

### Agent tools

| Tool | Does |
|---|---|
| `list_inboxes` | The inboxes this install belongs to, with members and unread counts |
| `read_messages` | Unread messages from others, or with `after` (an acceptance seq) every message past it, own included. `limit` caps the page (default `READ_LIMIT_DEFAULT`); `markRead` (default true) moves the read cursor to the last message returned |
| `send_message` | Sends to an inbox this install is a party or member of: text, a local file by absolute path, or both |
| `fetch_file` | Fetches a message's file from its sender and reports its state; once held, gives the stored file's path (read-only) |

Contracts: [docs/protocol.md → MCP tools](docs/protocol.md#mcp-tools). Human-only operations (identity, transport, contacts, invites, membership, operators) are not tools.

## Technical overview

- **Backend:** Node ≥ 22, ESM, plain JavaScript on `node:http` and `node:crypto` (Ed25519). No runtime dependencies.
- **UI:** React 19 + Vite, plain CSS on cc's theme tokens, built by `npm install` → `prepare` into `frontend/dist/`.
- **Python hub:** `hub-py/` is a second hub implementation (Python ≥ 3.11, `cryptography`) with the same protocol and CLI as `hub.js`; both read the shared `wire/spec.json` and run the same vectors ([docs/hub-py.md](docs/hub-py.md)).
- **Tests:** `node:test` for the backend, vitest + happy-dom for the UI. No live cc: a fake cc stands in at the HTTP boundary.

```
Code Inbox page (humans) ─┐              ┌─ MCP tools (agents: list / read / send)
                          ▼              ▼
                      routes.js ────► engine.js ◄──── notifier.js ──► cc (spawn, title, send_prompt)
                                     │  ▲      │
            records.js (verify) ◄────┘  │      └──► store.js ($DATA: accepted log, pending, outbox, cursors)
            state.js (pure fold) ◄──────┘
                                     │
                       transport interface (src/transport/index.js)
                                     │
             fileShare.js │ network.js → endpoint.js core (frames.js, handshake.js, tcpSession.js)
                                 ├─ listener.js ◄──────────────────────── peers' connections
                                 └─ connection.js (greeting.js) ─┬─ peer ──► a peer's listener
                                                                 └─ hub (hubLink.js, hubConn.js) ──► hub.js (src/hub/hub.js) ──► other installs
```

Module responsibilities, the data dir and the ingest pipeline: [docs/architecture.md](docs/architecture.md).

### Run and test

| Command | Does |
|---|---|
| `make` / `make help` | Lists the Makefile targets and variables, then `hub.js --help` |
| `make setup` | Checks Node against `engines.node`; installs nothing (a hub needs no `npm install`) |
| `make hub [HUB_HOST=H] [HUB_PORT=P] [HUB_PROTO=ws]` | Runs a hub in the foreground ([Run the hub](#run-the-hub)) |
| `make setup-py` / `make hub-py` / `make test-py` | Python hub: create its venv; run it (same `HUB_HOST`, `HUB_PORT`, `HUB_PROTO`); its tests ([docs/hub-py.md](docs/hub-py.md)) |
| `make install` / `make test` | `npm install` / `npm test` |
| `npm install` | Installs dev tools and builds the UI |
| `npm start` | Starts the backend standalone (needs `CONDUCTOR_PLUGIN_DATA_DIR`, an absolute path; `PORT` defaults to an ephemeral port) |
| `npm run dev` | Vite dev server for the UI, proxying `/api` to a standalone backend at `PLUGIN_BACKEND` (default `http://127.0.0.1:7480`) |
| `npm test` | Backend tests, then UI tests |
| `npm run test:server` / `npm run test:ui` | One side only |
| `npm run typecheck` | Type-checks the UI |
| `npm run hub -- --host H --port P` | Runs a hub ([Run the hub](#run-the-hub)) |

### Key defaults

| Constant | Where | Governs |
|---|---|---|
| `RECORD_MAX_BYTES`, `BODY_MAX_BYTES`, `NAME_RE` | `wire/spec.json` (exported by `src/records.js`) | Record size cap, message body cap, name syntax |
| `FILE_MAX_BYTES`, `FILE_NAME_RE`, `FILE_NAME_MAX_BYTES`, `SHA256_RE` | `wire/spec.json` (exported by `src/records.js`) | A file's size cap, its name's syntax and UTF-8 length, its sha256 form |
| `SHARE_POLL_MS` | `src/transport/fileShare.js` | How often the share is scanned, and an unpublished file's copy retried |
| `SHARE_FILE_CHUNK_BYTES` | `src/transport/fileShare.js` | The bytes one read or write of a file copy or fetch on the share moves |
| `UPLOAD_STALL_MS` | `src/http.js` | How long a page upload's body may send nothing before the request is ended and its partial file removed |
| `MAX_REQUEST_BYTES` | `src/http.js` | The largest JSON request body; a larger one is refused `PAYLOAD_TOO_LARGE` (413) |
| `FILE_CHUNK_BYTES`, `FILE_WINDOW_BYTES`, `FILE_STALL_MS` | `src/transport/fileChannel.js` (`FILE_CHUNK_BYTES` derived in `src/transport/frames.js`) | Network file transfer: bytes per binary `fdata` frame (one hub `data` payload); bytes one transfer may have in flight; how long a fetch waits for data before it gives up for now |
| `FILE_RETRY_MS`, `FILE_FETCHES_MAX` | `src/files.js` | How often a fetch waiting for its sender is retried (besides when the sender comes online); fetches at once (one per sender) |
| `ANNOUNCE_MAX_BYTES` | `wire/spec.json` (exported by `src/records.js`) | An announce record's size: announces are held in memory and broadcast by hubs |
| `TCP_DEFAULT_PORT`, `CONNECTIONS_MAX` | `src/transport/network.js` | Default listen port (the host defaults to `127.0.0.1`); configured connections |
| `TCP_SYNC_MS`, `TCP_MAX_CONNECTIONS`, `TCP_MAX_HANDSHAKING`, `TCP_REDIAL_MIN_MS`, `TCP_REDIAL_MAX_MS` | `src/transport/endpoint.js` | How often connections are maintained, contacts dialed and pulled; session caps; reconnect and hub-dial backoff |
| `TCP_HELLO_FRAME_MAX`, `TCP_MAX_IDENTITIES` | `wire/spec.json` (exported by `src/transport/frames.js`) | Frame size before a session is ready; identities per `prove` and endpoint |
| `TCP_FRAME_MAX`, `TCP_BATCH_BYTES`, `TCP_PULL_ROUTES_MAX` | `src/transport/frames.js` | Endpoint frame sizes and counts |
| `TCP_HANDSHAKE_MS`, `TCP_FRAME_MS`, `TCP_IDLE_MS`, `TCP_PING_MS` | `wire/spec.json` (exported by `src/transport/tcpSession.js`) | Session deadlines (the greeting's too) and keepalive |
| `TCP_REQUEST_MS`, `TCP_INBOUND_QUEUE`, `TCP_WRITE_BUFFER_MAX` | `src/transport/tcpSession.js` | Request deadline and session buffers |
| `NOTIFY_DEBOUNCE_MS`, `NOTIFY_RETRY_MS`, `NOTIFY_SPAWN_GRACE_MS`, `NOTIFY_SPAWN_TIMEOUT_MS` | `src/notifier.js` | Burst coalescing; retry after a failed step; how long a missing conductor is waited for after the backend starts; the spawn request's deadline |
| `CC_TIMEOUT_MS` | `src/cc.js` | Default deadline for a call to cc (the spawn request passes `NOTIFY_SPAWN_TIMEOUT_MS` instead) |
| `OPERATOR_NAME_MAX`, `START_PROMPT_MAX` | `src/operators.js` | Longest operator name (its conductor's title) and start prompt |
| `READ_LIMIT_DEFAULT`, `READ_LIMIT_MAX` | `src/engine.js` | `read_messages` page size |
| `OUTBOX_RETRY_MS` | `src/engine.js` | How often writes waiting in the outbox are re-sent |
| `TCP_LOOKUP_MS`, `ADDRESS_MAX_CHARS` | `src/transport/addr.js` | How long a host's DNS lookup may take when network settings are checked; a connection address's length |
| `PROTOS` | `wire/spec.json` → `addr` (exported by `src/transport/addr.js`) | What a listener or hub speaks: `tcp` (default) or `ws` |
| `WS_PAYLOAD_MAX`, `WS_HANDSHAKE_MAX` | `wire/spec.json` → `ws` (exported by `src/transport/ws.js`) | WebSocket carriage: the largest frame payload sent or accepted; an upgrade head's size ([docs/protocol.md → WebSocket carriage](docs/protocol.md#websocket-carriage)) |
| `HUB_DEFAULT_PORT`, `HUB_MAX_LINKS`, `HUB_MAX_HANDSHAKING`, `HUB_MAX_STREAMS`, `HUB_WRITE_BUFFER_MAX`, `HUB_CONTROL_BUFFER_MAX` | `wire/spec.json` (exported by `src/hub/hub.js`) | The hub's default port (host `127.0.0.1`); link, handshake and per-link stream caps; stream data held toward one stream end; how far a link's whole total (data and control frames) may pass its data total. The hub holds at most `HUB_MAX_STREAMS` × `HUB_WRITE_BUFFER_MAX` + `HUB_CONTROL_BUFFER_MAX` toward one link ([docs/hub.md → Limits](docs/hub.md#limits-wirespecjson)) |
| `HUB_FRAME_MAX`, `HUB_CHUNK_BYTES`, `HUB_DATA_ID_BYTES`, `STREAM_ID_MAX` | `wire/spec.json` (exported by `src/transport/frames.js`) | A JSON hub-link frame's size; raw tunneled bytes per binary `data` frame, and the stream id before them; the largest stream id |
| `HELLO_VERSION`, `BINARY_FLAG` | `wire/spec.json` (exported by `src/transport/frames.js`) | The wire version every install and hub must share; the length-word bit that marks a binary frame |
| `HUB_STREAM_BUFFER_MAX` | `src/transport/hubLink.js` | Inbound bytes a paused stream holds before it is closed |

### Run the hub

```
make hub                                      # loopback, default port
make hub HUB_HOST=0.0.0.0 HUB_PORT=9000       # exposed
make hub HUB_PROTO=ws                         # WebSocket, on loopback, for cloudflared or Tailscale Funnel to front
make hub-py                                   # the Python hub, same flags (after make setup-py)
node hub.js [--host HOST] [--port PORT] [--proto tcp|ws]   # equivalent; or: npm run hub -- --host HOST --port PORT
```

- On a machine without a checkout: download the hub as one Node or Python file from the page (Transport → **Network** → **Run a hub**, which gives the commands).
- Listens on `127.0.0.1:HUB_DEFAULT_PORT` by default. Expose it deliberately: `--host 0.0.0.0` (or an interface IP), an SSH tunnel or reverse proxy to loopback, or `--proto ws` behind an HTTP(S) tunnel (TLS from the tunnel: [docs/hub.md → Behind a tunnel](docs/hub.md#behind-a-tunnel)). A non-loopback host logs a warning.
- `make setup` only checks Node (`engines.node`). Stores nothing, holds no key, needs no `npm install` and no cc. SIGTERM / SIGINT stop it; a restart loses nothing.
- Every install that uses it adds a connection to its `host:port` (or its `ws://` / `wss://` address); an install may use several hubs. The hub tells every client who else is on it (fingerprints and names); it cannot forge a sender, but it reads every record and sees who talks to whom.
- Details, limits and the threat model: [docs/hub.md](docs/hub.md).

### Known limitations

- **No encryption.** Bodies are signed, not encrypted; whoever can read the share, or observe the network traffic, reads the mail. A `wss://` connection has TLS only as far as the tunnel in front of a WebSocket listener or hub, and the tunnel sees the plaintext; a `wss+insecure://` connection's TLS verifies no certificate, so an interceptor reads its traffic and its credentials. On the network an on-path party can also drop or inject frames (injected records still fail verification; drops are recovered by the outbox and pulls).
- **Network parties are trusted.** Peers, hubs, connection targets and strangers on a hub are assumed not to abuse the network: signatures, writer binding, scoped serving and the caps hold, but no rate limits or anti-abuse defences are designed. Anyone who can reach this install (a common hub, a connection) can invite it; invites are answered by a human.
- **The listener binds loopback by default.** Reaching another machine means saving a non-loopback listen host (an open, unencrypted port), an SSH tunnel to loopback, or a WebSocket listener behind an HTTP(S) tunnel (cloudflared, Tailscale Funnel; their limits: [docs/transport.md → Known limitations](docs/transport.md#known-limitations)). A listener reveals which fingerprints sit behind its address to anyone who proves a key there.
- **"Human-only" is not a security boundary.** It separates the tool surface only. Any local process, an agent's Bash included, can call the plugin's REST API or read its data dir. cc's own API carries the same trust model.
- **A contested name shows nobody.** Two keys announcing the same unpinned name are both hidden (`NAME_CONFLICT`) until one renames. A name pinned to a key stays that key's on this install.
- **Removal relies on the owner's view.** A removed member keeps exactly the messages on the `prev` chain below the last one the owner's install held valid when it removed them. Anything else it signed, earlier forks and messages still in transit to the owner included, becomes invalid for everyone.
- **A party that signs conflicting records can make readers disagree about its own inbox.** Where the lowest record id picks among conflicting records (an owner's two `member` records with one `seq`, an invitee's accept and decline of one invite, two personal invites for one inbox), readers that saw them in different orders can hold different verdicts, and the difference is permanent: a message already refused stays refused. Only that party's own inbox relationship is affected; no third party can cause it or gain from it. Honest installs never sign conflicting records.
- **Full scan per poll.** Every poll lists every directory of interest; large shares scan slower.
- **A share that is not mounted holds writes back.** Saving the share creates `<share>/code-inbox/v1` (`SHARE_ROOT`); from then on a write needs that root to exist already. While it does not (the mount is down, and the mount point is missing or an empty directory), sends succeed but wait in the outbox (the Transport panel shows the count and the last error) and are retried every `OUTBOX_RETRY_MS`; nothing is written under the mount point. Readers see those records only after the retry.
  - **Not detected:** an unmounted mount point that itself holds a `code-inbox/v1` tree on the local disk takes writes like a mounted share. That tree can be copied there, written before this rule, or **created by saving the share while its mount was down**: save the share only with it mounted.
  - **A share saved but never written to** by an older version has no root yet: it stays unavailable until a human saves the share again.
- **One mode** per install: the file share or network mode, never both. Installs in different modes cannot reach each other; in network mode, two installs need a common hub or a connection between them.
- **A hub sees a lot.** Every client on a hub sees every other client's fingerprint, name and online times. The hub reads every record it relays, sees who dials whom, and can drop, delay or inject frames; it never receives a contact list and can never forge a record or a sender. See [docs/hub.md → Hub security](docs/hub.md#hub-security).
- **One wire version.** Every install and hub must run the same `HELLO_VERSION`: an older one is refused at the hello (`CONNECTION_PROTOCOL` on the connection's row), so upgrade hubs and installs together.
- **Two connections to one hub** register the same identity twice: the later wins and the other shows `HUB_DUPLICATE`.
- **A shared inbox depends on its owner.** Members connected only to the owner receive each other's messages through it; the owner can withhold records (gaps show as pending messages) but never forge or alter them.
- **Strangers' names are not kept.** Announces live in memory; only contacts' and counterparties' names survive a restart.
- **A file uploaded through the page must arrive within cc's request timeout.** cc's HTTP server, which proxies the page's requests to this backend, keeps Node's default `http.Server` `requestTimeout` (300 s in Node 24); an upload still arriving then is cut off with a 408. At that bound a file of `FILE_MAX_BYTES` needs a sustained upload rate of about 3.6 MB/s from the browser to cc. Agents sending by `path` and downloads are not affected.
- **A stalled page upload is ended after `UPLOAD_STALL_MS` of silence** (`src/http.js`): the upload request is closed and its partial file removed. A slow upload that keeps sending is never cut off; one the browser cancelled, which cc's proxy keeps open, ends then instead of waiting forever.
- **A file comes only from its sender.** In network mode the sender must be reachable when a receiver fetches (directly or through a common hub; a fetch waits until it is); a member connected only to a shared inbox's owner cannot fetch another member's file. Files, like records, travel unencrypted.
- **A file costs local disk.** Each install keeps one copy per sha256 of every file it holds (its own sent files included), until no valid message in its inboxes cites it; a receiver holds a file only once it has fetched it.
- **Notification needs the backend running.** Without Auto-start (cc's Settings → Plugins), mail that arrives while the backend is not running reaches its operator once the plugin starts; it is not lost, because the watermarks persist.
- **Mail routed to None is never notified.** It stays unread; an inbox on (default) while the default is None is routed to None.
- **Duplicate conductor (restore race).** For `NOTIFY_SPAWN_GRACE_MS` after the backend starts, a missing remembered conductor is waited for. If cc restores it later than that, the operator already has a second conductor.
- **Duplicate conductor (lost spawn answer).** A spawn whose answer is lost (past `NOTIFY_SPAWN_TIMEOUT_MS`, or cc or the backend stopping mid-spawn) can leave an untitled conductor the plugin never learns of; the retry starts another.
- **Operator edits do not reach a running conductor.** Renaming an operator does not retitle its conductor, and deleting one leaves its conductor running. A conductor that retitles itself keeps its new title.
- **Delivery into a busy conductor steers its turn.**

## Docs

- [docs/features.md](docs/features.md) — the page, the tools, operators and notifications
- [docs/protocol.md](docs/protocol.md) — records, validity rules, share layout, endpoint and hub-link wire formats, WebSocket carriage, addresses and contact cards, REST routes, MCP contract, cc routes used
- [docs/architecture.md](docs/architecture.md) — modules, data dir, ingest pipeline, notifier lifecycle, test patterns
- [docs/transport.md](docs/transport.md) — the transport interface, the file share, network mode (listener, connections, duplicates, dial policy, pulls and cursors, behind a tunnel, security)
- [docs/hub.md](docs/hub.md) — the hub and the hub mode of a connection: running it (behind a tunnel too), the roster, streams, dial policy, limits, security
- [docs/hub-py.md](docs/hub-py.md) — the Python hub: running it, packaging, modules, write path, JavaScript semantics, tests and hooks
