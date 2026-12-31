# Python hub (`hub-py/`)

A second implementation of the hub ([hub.md](hub.md)) in Python: the same wire protocol, limits, behaviour and command line as `hub.js`, so existing clients connect to it unchanged. Both hubs read `wire/spec.json` and are held to the same vectors in `wire/vectors/`. Nothing is stored, no key is held, and it binds loopback unless `--host` is given.

## Running it

| | |
|---|---|
| Setup | `make setup-py`: creates `hub-py/.venv` (needs `python3` with the venv module; Debian/Ubuntu: `python3-venv`) and runs `pip install -e hub-py` (needs network for `cryptography`). It first checks the interpreter (`PYTHON`, default `python3`) against `requires-python` in `pyproject.toml` and stops with both versions named when it is older; only the `>=X.Y` form is read |
| Run | `make hub-py [HUB_HOST=H] [HUB_PORT=P] [HUB_PROTO=ws]`, or `hub-py/.venv/bin/python -m code_inbox_hub [--host HOST] [--port PORT] [--proto PROTO]`. `make hub-py` without the venv exits 1 with "run make setup-py" |
| Flags, defaults, refusals, output, signals, exit codes | Exactly `hub.js`'s ([hub.md → Running the hub](hub.md#running-the-hub)); pinned by `wire/vectors/cli.json` against both CLIs. The usage text's first line names `python -m code_inbox_hub` (from the single file: `python3 <file name>`). The argument parser is hand-written to mirror `util.parseArgs` in strict mode (no abbreviations, no short options, no positionals; `argparse` allows all three) |
| Single file | `python3 code-inbox-hub.py [flags]`: no checkout and no install, only a Python and a `cryptography` that meet `pyproject.toml` ([Packaging](#packaging)) |
| Listen failure | Message on stderr, exit 1 (as Node's unhandled rejection) |
| Platforms | Linux and macOS. The CLI runs on `asyncio.Runner(loop_factory=asyncio.SelectorEventLoop)` and `signal.signal` + `call_soon_threadsafe` |

## Packaging

- `hub-py/pyproject.toml` is the single source for the minimum Python (`requires-python`) and the one dependency (`cryptography`, for Ed25519). The Makefile reads the minimum from it and repeats neither.
- `code_inbox_hub/wire.py` finds `wire/spec.json` relative to its own file, so the package runs from a checkout (the editable install), not from a wheel. `hub-py/tests/` is not packaged.
- **Single file** (`code-inbox-hub.py`): `pythonHub()` in `scripts/hubFiles.mjs` generates it at UI build: a header (`MIN_PYTHON` and `MIN_CRYPTOGRAPHY` from `pyproject.toml`, `REQUIREMENT`, and `FILES`, every `code_inbox_hub/*.py` as string literals, the spec embedded in `wire.py`), then `hub-py/single_file.py` verbatim. It needs no Node module, only `node` to build.
- `single_file.py` refuses, on stderr with exit 1 (exit 2 stays usage): a Python older than `MIN_PYTHON` (names the interpreter and its version); a `cryptography` that is missing, older than `MIN_CRYPTOGRAPHY` or does not load (gives that interpreter's `pip install` command). Then it imports `FILES` from memory through a finder first on `sys.meta_path`, so an installed `code_inbox_hub` is never used. It must parse on an old Python: its header comment lists what that rules out.
- `hub-py/.venv/`, `__pycache__/` and `*.egg-info/` are git-ignored.

## Modules

| Python (`hub-py/code_inbox_hub/`) | Mirrors | Notes |
|---|---|---|
| `wire.py` | `src/wire.js` | Loads `wire/spec.json` read-only. `pattern()` compiles a spec's JS regex source with `$` → `\Z` and `re.ASCII`; always used through `fullmatch` |
| `jsjson.py` | `JSON.parse` / `JSON.stringify` / `===` | See [JavaScript semantics](#javascript-semantics) |
| `frames.py` | `FrameError`, `encodeFrame`, `createDecoder`, `parseHubFrame`, `BinaryFrame`, `binaryHeader`, `encodeHubData`, `parseHubData` | Schemas built from the spec's closed vocabulary of field kinds; a kind it lacks raises at import. `Decoder(max_frame, binary_max=0)` reads the length word's bit 31 as Node does: a binary frame (`BinaryFrame`, never parsed) under `binary_max`, 0 refusing every one; `hubconn.py` sets it to `HUB_BINARY_MAX` once ready and parses each binary body with `parse_hub_data` |
| `identity.py` | `fingerprint`, `verifySignature` | Ed25519 through `cryptography`; see [Signature verdicts](#signature-verdicts) |
| `records.py` | the announce path of `decodeRecord`; `RECORD_FIELD_KINDS` | `decode_announce(bytes)` → payload or `None`: exactly the hub's test "decodes, and is an announce". It builds every record type's schema at import, so it has every field kind the spec uses (`_KINDS`: `text` and `file` included, each read as `src/records.js` reads it), though it judges only announces |
| `handshake.py` | `proofBytes`, `verifyProofs`, `newHandshakeNonce` | |
| `addr.py` | `isHost`, `isLoopbackHost`, `validateHubListen` (with `proto`, one of `PROTOS`) | IP literals follow Node's `net.isIP` (an IPv6 zone id allowed); loopback is explicit (127/8, `::1`, `::ffff:127/104`), never `ipaddress.is_loopback` |
| `netio.py` | the subset of `net.Socket` / `net.Server` the hub uses | See [Write path](#write-path-netiolinksocket) |
| `ws.py` | the server half of `src/transport/ws.js` | `parse_upgrade_request`, `upgrade_response`, `refusal`, `ws_accept`, `WsDecoder` (masked input required), `encode_ws_frame` / `encode_ws_write` (unmasked), `WsLinkSocket` ([Write path](#write-path-netiolinksocket)). Standard library only. Unmasking is one big-int XOR (`unmask`: `int.from_bytes` of the payload XOR the repeated key), at C speed: a per-byte loop would take minutes per GiB |
| `hubconn.py` | `createHubConn`, hub role | Same phases, deadlines and `onData` loop; teardown runs synchronously inside `close()` / `destroy()`. A `FrameError` closes the link with its code, any other exception destroys it; nothing is logged per connection |
| `hub.py` | `createHub`, `HUB_LIMITS` | `create_hub(host, port, proto, limits, create_server)` (`proto` `ws`: each accepted link under `WsLinkSocket`) → `listen()` (async), `close()` (callable from outside the loop, as in Node), `stats()`. `limits` keys are Node's `HUB_LIMITS` names (camelCase); an unknown key raises. `stats()` has the same keys as Node's |
| `__main__.py` | `hub.js` | Thin wiring: `run(prog)`, `prog` being what the usage line names |

`hub-py/single_file.py` is not part of the package: it is the single file's entry code ([Packaging](#packaging)).

## Write path (`netio.LinkSocket`)

The hub releases a stream's budget when each write leaves the process ([hub.md → Hub server behaviour](hub.md#hub-server-behaviour-srchubhubjs)). asyncio transports report only the total unsent size and pause/resume watermarks, never when one write finished; a steadily reading receiver would stay over budget and the hub would close streams Node keeps open. So `LinkSocket` owns the socket (non-blocking, `add_reader` / `add_writer`):

- `write(buf, cb)` queues the chunk and adds its length to `writable_length`; unless corked it tries `send` at once. A chunk counts in full until its last byte is sent; then `writable_length` drops immediately and `cb(None)` runs one loop turn later (Node defers write callbacks the same way).
- `cork()` / `uncork()` queue without sending (nested count) and resume.
- `destroy()` aborts: closes the socket and calls every pending `cb` (deferred) with an error, so no budget stays held. `destroy_soon()` flushes (a corked socket included), shuts down the write side, then closes.
- A failed `send` is reported a loop turn later (as Node reports it), so a `write` never tears hub state down from inside its caller.
- EOF from the peer: the close event fires at once and the socket then runs `destroy_soon` (`allowHalfOpen: false`). Node fires `close` a moment later, after its own flush; the difference is not observable from outside the process.
- `netio.Server.listen(port, host)` binds the **first** address `host` resolves to (as `dns.lookup` does; asyncio's `create_server` would bind all of them), with `SO_REUSEADDR`, dual-stack for `::` (`IPV6_V6ONLY=0`) and backlog 511. `TCP_NODELAY` is set at accept. Refusals at accept (`maxLinks`, `maxHandshaking`) close the socket before a hello is written.

**`ws.WsLinkSocket`** (`--proto ws`) sits on a `LinkSocket` with the surface `hubconn.py` uses (`on`, `write(buf, cb)`, `writable_length`, `destroyed`, `destroy()`, `destroy_soon()`), and keeps this write path: every write goes through `LinkSocket.write`, one call per frame (header and payload in one buffer), the write's callback on its last frame; writes before the upgrade (the hub's `hello`) are queued in order, counted in `writable_length` and sent after the `101`; pongs and close frames go through `LinkSocket.write` too; `destroy()` destroys the link at once (synchronous teardown) and fails queued callbacks deferred. It attaches its own `data` handler at construction, so the upgrade head is read at once, and never pauses.

The roster pump is deferred with `loop.call_soon`, which runs after every I/O callback already ready, as `setImmediate` does: a registration that replaces another sends one `peer` and no `gone`.

## JavaScript semantics

The wire format is defined by what Node accepts; `jsjson.py` and the readers above reproduce it, pinned by `wire/vectors/frames.json`, `records.json` and `kinds.json`:

- **Text:** frame text is decoded with replacement of invalid UTF-8 (as `Buffer.toString`); record payload text strictly. `NaN` / `Infinity` are refused, nesting too deep for the parser is "not JSON", a duplicate key keeps the last value.
- **Numbers:** `1e0` and `2.0` are the integers 1 and 2 (`is_safe_integer`, which excludes `bool`; accepted values are normalized to `int` so the hub never writes `1.0`). `===` against an enum or `HELLO_VERSION` is `js_equal`: `true` equals no number.
- **Base64url:** the pattern, then the length cap, then decode with padding added (a bad length refuses), then a canonical re-encode compare and the byte-range check.
- **Binary frames:** a length word of `BINARY_FLAG` or more is binary (length = the rest), checked against the binary limit before any body is buffered; a binary body is never decoded as text. A `data` body's stream id is the first `HUB_DATA_ID_BYTES` big-endian; the hub re-heads it with `encode_hub_data` and copies the bytes as they are.
- **Envelope:** once `v` is the number 1 and the other three are base64url strings, the canonical text is exactly `{"v":1,"key":…,"payload":…,"sig":…}`; the input must equal it.
- **Output:** compact, insertion order, no `ASCII` escaping; every value the hub writes is ASCII-safe after validation.
- **UTF-8 lengths:** a `text` field counts a lone surrogate as 3 bytes (`surrogatepass`), as `Buffer.byteLength` counts its replacement; a file name with a lone surrogate is refused (strict encode), as `isWellFormed()` refuses it.

## Signature verdicts

`identity.verify_signature` refuses a small-order public key or a small-order `R` (any of the eight small-order points, in canonical or non-canonical encoding, either sign bit) before calling OpenSSL, and otherwise relies on OpenSSL. The Python hub pins these verdicts explicitly rather than inheriting OpenSSL's: OpenSSL builds differ on them, and the hub must give the verdict Node gives. `wire/vectors/records.json` has the cases (an identity-point key, an honest key with `R` = the identity point, non-canonical encodings of the identity point).

## Tests

| File | Pins |
|---|---|
| `hub-py/tests/test_vectors.py` | every shared vector against the Python modules (a records vector asserts only `announce`; a kinds vector asserts `_KINDS`; the binary decode, `encodeHubData` and `parseHubData` vectors; the server-side rows of `ws.json`) |
| `hub-py/tests/test_hub_close.py` | `close()` with registered links from synchronous code: every link hears `bye STOP` and none is left |
| `hub-py/tests/test_netio.py` | `LinkSocket` over a `socketpair`: callback order, deferral and full-length counting of partial sends, cork/uncork, destroy firing pending callbacks, `destroy_soon` flushing, EOF |
| `hub-py/tests/test_ws.py` | `WsLinkSocket` over a `socketpair`: writes before the upgrade flushed after the `101`, one deferred callback per write after its frames left, synchronous `destroy()` failing pending callbacks, ping → pong, a refused request's status, a text frame closed 1003 |
| `tests/hubWs.test.mjs` | both hubs with `--proto ws`: registration, roster and messages; the same refusal status from both; per-stream back-pressure over WebSocket |
| `tests/hub.test.mjs` | every hub-server invariant on both hubs, as two subtests (`node`, `py`) per title |
| `tests/pyhubCli.test.mjs` | `wire/vectors/cli.json` and the listening line, stderr, warning, signals and a real registration, against both CLIs |
| `tests/hubFilePy.test.mjs` | the generated `code-inbox-hub.py`, alone in a temp folder: the CLI suite of `tests/pyhubCli.test.mjs` (`tests/hubCliSuite.mjs`), two installs exchanging a message through it over tcp and ws, a decoy `code_inbox_hub` never imported, each refusal, parsing as Python 3.7, and the requirement forms `hubFacts` accepts |
| `tests/makefilePy.test.mjs` | the `setup-py` / `hub-py` / `test-py` targets (dry runs and refusals; never the network) |

Run: `make test-py` (the Python unit tests, then the Node suites above with `CODE_INBOX_REQUIRE_PYHUB=1`). `npm test` also runs the py subtests when the venv exists.

### Test hooks

`tests/hubImpls.mjs` runs the Node hub in-process and the Python hub as a subprocess of `hub-py/tests/harness.py`, so `tests/hub.test.mjs` can reach what it reaches in-process on the Node hub: `hub.stats()`, `hub.close()` and `accepted[i].cork()` / `uncork()` / `writableLength()`. Both adapters return promises-or-values; tests `await` them.

- The harness is test-only: nothing in `code_inbox_hub` imports it, and it is not packaged. `python harness.py --port N --proto tcp|ws --limits JSON` prints `listening <port>`, then answers JSON lines on stdin (`{"id","op","i"?}` → `{"id","ok"}` or `{"id","error"}`; ops `stats`, `cork`, `uncork`, `writableLength`, `close`). It records each accepted socket before the hub's accept check, as the Node adapter's `createServer` wrapper does. stdin EOF ends it.
- `CODE_INBOX_PYTHON` names the interpreter (default `hub-py/.venv/bin/python`). The probe is `python -c "import cryptography, code_inbox_hub"`. When it fails, each py subtest is skipped with `Python hub unavailable (<reason>): run make setup-py`.
- `CODE_INBOX_REQUIRE_PYHUB=1` makes the probe's failure throw instead, so the file fails; `make test-py` sets it.

## Known limitations

- **Windows is untested.** The hub drives sockets through `add_reader` / `add_writer`, which needs a selector loop.
- **EOF teardown timing** differs by a loop turn from Node's ([Write path](#write-path-netiolinksocket)).
- **A zone-qualified loopback host does not bind.** `--host '::1%eth0'` exits 1 on the Python hub (`getaddrinfo` refuses it), where `hub.js` binds it. A zoned host such as `fe80::…%<iface>` binds on both. The Python hub's extra strictness fails closed.
- The package runs from a checkout only (it reads `wire/spec.json` beside itself); the [single file](#packaging) carries the spec and runs anywhere.
