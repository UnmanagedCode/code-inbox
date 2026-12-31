# Protocol

Every wire format code-inbox owns, and the cc routes it uses. The record codec lives in `src/records.js`; the validity rules in `src/state.js`.

**Shared wire spec.** Every limit, pattern, record field table and frame schema a hub needs is in `wire/spec.json` (sections `records`, `frames`, `hubLink`, `session`, `proof`, `addr`, `hub`), read by the Node modules through `src/wire.js`. Schemas are data in a closed vocabulary of field kinds, implemented once per language; cross-field record rules and endpoint-only frames (`prove`, `rec`, `pull`, `recs`) are code. `wire/vectors/*.json` pin framing, frame and record schemas, announce verification (a small-order key or `R` is refused), handshake proofs, address rules and the hub CLI; `tests/vectors.test.mjs` runs them against the Node modules, and any other implementation runs the same files.

## Records

### Envelope

The bytes of a record (a file on the share, a session frame's `rec`, a hub roster entry's `rec`, a contact card's payload) are exactly:

```
{"v":1,"key":"<b64url raw public key>","payload":"<b64url payload JSON>","sig":"<b64url signature>"}
```

- Keys in that order, no others, no whitespace: the bytes must equal `JSON.stringify` of the parsed object.
- `key`: the signer's 32-byte raw Ed25519 public key. `sig`: 64 bytes.
- **Signature** over `"code-inbox/v1\0" ‖ payloadBytes`. It signs the stored payload bytes, so no canonicalisation is needed.
- **Record id** = the first 32 hex of sha256(payloadBytes). Records are deduplicated by id.
- **Fingerprint** of an identity = hex sha256 of its raw public key (64 hex). Displayed as its first 32 hex in groups of 4.

### Verification order (on every read)

| Step | Refusal reason |
|---|---|
| 1. size ≤ `RECORD_MAX_BYTES` (an announce: ≤ `ANNOUNCE_MAX_BYTES`, checked once its type is known) | `TOO_LARGE` |
| 2. the envelope parses as JSON | `BAD_JSON` (the only retryable reason: the file may still be arriving) |
| 3. strict envelope shape (above) | `BAD_ENVELOPE` |
| 4. Ed25519 verify | `BAD_SIGNATURE` |
| 5. `payload.signer === fingerprint(key)` | `SIGNER_MISMATCH` |
| 6. payload schema for its type | `BAD_PAYLOAD`, `BAD_NAME`, `INBOX_ID_MISMATCH`, `SELF_ADDRESSED` |
| 7. route binding (below) | `ROUTE_MISMATCH` |
| 8. authorization against what is known (record types below) | the type's reason, or held **pending** |

### Bounds

| Constant (`wire/spec.json`, exported by `src/records.js`) | Bounds |
|---|---|
| `RECORD_MAX_BYTES` | a whole record. `encodeRecord` refuses to sign a larger one (`RECORD_TOO_LARGE`), so no install signs, or accepts from itself, a record its readers would reject |
| `BODY_MAX_BYTES` | a message body, as UTF-8 bytes. A send whose encoded record would still exceed `RECORD_MAX_BYTES` (heavily escaped characters) is refused `BODY_TOO_LARGE` too |
| `FILE_MAX_BYTES` | a file a message carries (`msg.file.size`); a send of a larger one is refused `FILE_TOO_LARGE` |
| `FILE_NAME_RE`, `FILE_NAME_MAX_BYTES` | a file's name: no `/`, `\` or control character (U+0000–U+001F, U+007F), not `.` or `..`, no lone surrogate, at most `FILE_NAME_MAX_BYTES` UTF-8 bytes |
| `SHA256_RE` | a file's sha256: 64 lowercase hex |
| `NAME_RE` | identity and inbox names: one short token, so a peer-chosen name cannot carry markup or prose into a prompt |
| `ANNOUNCE_MAX_BYTES` | a whole announce record: held in memory per identity and broadcast by hubs. `encodeRecord` refuses a larger one, `decodeRecord` refuses one `TOO_LARGE` |

Ids and nonces are 32 lowercase hex (`ID_RE`); fingerprints 64 (`FP_RE`); `ts` is an integer from 0 to `TS_MAX` (ms since the epoch, the signer's clock, never trusted for ordering). A `msg` body is non-empty unless the message carries a `file`.

**Field kinds** (`records.types` in `wire/spec.json`; the checkers are `RECORD_FIELD_KINDS` in `src/records.js` and `_KINDS` in `hub-py/code_inbox_hub/records.py`, pinned by `wire/vectors/kinds.json`):

| Kind | Accepts |
|---|---|
| `text` | a string of at most `BODY_MAX_BYTES` UTF-8 bytes (a lone surrogate counts as the 3 bytes of its replacement); empty allowed |
| `file` | exactly `{name, size, sha256}` in any key order: `name` by `FILE_NAME_RE` and `FILE_NAME_MAX_BYTES`, `size` a safe integer from 0 to `FILE_MAX_BYTES` (an empty file is allowed), `sha256` by `SHA256_RE`. Any other key is `BAD_PAYLOAD` |

### Self-certifying inbox ids

- Personal: `hex(sha256("code-inbox/personal\0" + inviterFp + "\0" + inviteeFp + "\0" + nonce))[0..32]`
- Shared: `hex(sha256("code-inbox/shared\0" + ownerFp + "\0" + nonce))[0..32]`

Verification recomputes the id from the record's own fields (`inbox-create`, `invite` of both kinds, and `inbox-delete` of both kinds), so nobody can mint a record claiming another's inbox. A shared `invite` or `inbox-delete` carries the inbox's nonce, which also proves its signer is the owner; a personal `inbox-delete` recomputes with its signer and `to` in either order, which proves its signer is a party.

### Record types

Every payload has `type`, `signer`, `ts`; no other fields than listed.

| Type | Fields | Route | Accepted when | Pending while |
|---|---|---|---|---|
| `announce` | `name` (any other field, `addr` included, is `BAD_PAYLOAD`) | directory | always (it certifies its own key). **Never logged:** it goes to the engine's memory directory ([Names](#names)) | — |
| `inbox-create` | `inbox`, `nonce`, `name` | directory | the id recomputes | — |
| `invite` | `to`, `kind: personal\|shared`, `inbox`, `nonce` | mailbox(`to`) | personal: the id recomputes. Shared: the id recomputes from signer + nonce and the `inbox-create` is known (`NOT_OWNER` otherwise) | shared: the `inbox-create` is unseen |
| `invite-response` | `to`, `invite` (record id), `inbox`, `accept: boolean` | mailbox(`to` = inviter) | the invite's `to` is the signer, its signer is `to`, same inbox (`RESPONSE_MISMATCH`) | the invite is unseen |
| `join-request` | `to` (owner), `inbox` | mailbox(owner) | the inbox's owner is `to` (`NOT_OWNER`) | the `inbox-create` is unseen |
| `join-response` | `to`, `request` (record id), `inbox`, `accept: false` | mailbox(requester) | the signer is the request's `to`, `to` its signer (`RESPONSE_MISMATCH`). A decline only: an admission is a `member` record | the request is unseen |
| `member` | `inbox`, `seq ≥ 1`, `op: add\|remove`, `member`, `keepHead: msgId\|null` (on every remove, never on an add) | inbox(id) | the signer is the owner (`NOT_OWNER`), `member` is not the owner (`BAD_MEMBER_OP`) | the `inbox-create` is unseen |
| `msg` | `inbox`, `body` (`text`), optionally `file` (`file`: the manifest of a file it carries), and on a shared inbox both `epoch` and `prev: msgId\|null` (the same sender's previous message in that inbox; null for its first). `body` may be empty only with a `file` (`BAD_PAYLOAD`) | inbox(id) | see below | see below |
| `inbox-delete` | `kind: shared\|personal`, `inbox`, `nonce`; a personal one also `to` (the other party) and `invite` (the personal invite's record id), a shared one neither (`BAD_PAYLOAD`) | shared: directory; personal: mailbox(`to`) | always: the id recomputes from the signer (`INBOX_ID_MISMATCH` at decode) | — (never pends) |
| `inbox-leave` | `to` (the owner), `inbox`, `epoch` (the leaver's current epoch) | mailbox(`to`) | `to` is the inbox's owner (`NOT_OWNER`), the signer is a member at `epoch` (`NOT_MEMBER`). An owner's own leave is `SELF_ADDRESSED` | the `inbox-create` (`INBOX_UNSEEN`) or the epoch (`EPOCH_UNSEEN`) is unseen |

**A message to a personal inbox** is valid when its signer is the inviter or invitee (`NOT_PARTY`), it carries no `epoch` (`BAD_EPOCH`), and the invite's response accepts (`INVITE_DECLINED`). Pending while no response is seen.

**A message to a shared inbox** is valid when, in this order:

1. it carries an `epoch` (`BAD_EPOCH`) and the signer was a member at that epoch (`NOT_MEMBER`);
2. its `prev` is `null`, or a currently valid message by the same signer in the same inbox. A `prev` that is another signer's or another inbox's record is `BAD_PREV`; one that is refused or invalid is `PREV_REJECTED`; one unseen, pending or not yet settled leaves the message pending (`PREV_UNSEEN`, `PREV_UNSETTLED`). Validity is therefore prefix-closed along `prev`;
3. for every later `member remove` of the signer, the message is on that removal's kept chain (`REMOVED`; see [Removal](#removal)). Pending while a link of the chain is unseen (`CHAIN_UNSEEN`).

Pending while the inbox or the epoch is unseen.

A `file` changes none of these rules: a file message is valid, pending or refused exactly as the same message without it. The manifest is display data and the key to the bytes, which never travel inside a record; they are stored by `sha256`, never under `name` ([architecture.md → Files](architecture.md#files)).

### Membership by epoch

- `inbox-create` is epoch 0, with the owner as the only member.
- Member record `seq` = n moves the inbox to epoch n; the member set at epoch n applies records 1..n in order. An epoch counts as seen only once every record 1..n is.
- Two member records with the same `seq`: the lowest record id wins, on every install.
- The owner assigns `seq` = highest it knows + 1. A sender cites its current epoch.

### Removal

- Every shared-inbox message names its sender's previous **valid** message there in `prev` (`null` for its first), so each sender's messages form a hash chain: each id commits to its `prev`.
- On removal the owner's install writes `keepHead`: the id of the member's last message **valid** on its install (acceptance order), or `null`. The record has a fixed size however much the member wrote.
- **Kept chain** (`keptChain`, `src/state.js`): `keepHead`, then each `prev` back, walking through accepted **and pending** records, while each link is a message by the member in that inbox. The walk ends at `null`, at a refused id, or at a record that is not the member's.
- **Why the chain is exactly what the owner held:** validity is prefix-closed, so when the owner wrote the removal every message on the chain below its `keepHead` was valid on its install; and since every id commits to its `prev`, no other record can sit on that chain.
- A message cited at an epoch before the removal is valid only if it is on the kept chain. Every reader decides the same way, with no clock involved:
  - a later message (on top of `keepHead` or anything below it) is off the chain, whatever `epoch` it cites;
  - a fork, or a message pre-signed before the removal but not held valid by the owner, is off the chain;
  - a message whose `prev` points at a pre-signed one stays pending on the owner's install (its `prev` is unseen), so it is never on the chain; once the pre-signed one arrives and is refused, it is refused too (`PREV_REJECTED`).
- While a link of the chain is unseen, a message not yet reached waits (`CHAIN_UNSEEN`); the link, when it arrives, is reached by the walk. Once the walk ends without reaching a message, that message is refused for good.
- After a re-add, messages citing the new epoch are valid again; a re-added sender chains onto its last valid message, never onto one the removal refused.
- Validity is recomputed against everything known, so a message accepted before a removal that does not reach it becomes **hidden** everywhere, together with everything built on it.
- **Convergence:** pending records and refused ids take part in every verdict, refusals are terminal, and refused ids are kept across restarts (`rejected.ndjson`). The rule is built so readers that end with the same records hold the same **valid** and **refused** sets, whatever order the records arrived in. Whether a refused message was refused at ingest or accepted first and invalidated later depends on arrival order; which messages are valid does not. The test "readers fed the same records in any order reach the same valid and refused sets with nothing pending" checks this on one record set (two removals, a re-add, chains, a fork, a stale write, pre-signed links) in fixed and seeded shuffled orders, and across a reader restart.
- **Equivocation breaks convergence, for the equivocator's own relationship only.** Where the protocol picks the lowest record id among conflicting records, a party that signs two conflicting ones can make readers diverge:
  - an owner signing two `member` records with one `seq`;
  - an invitee signing both an accept and a decline of one invite: one reader can refuse a message `INVITE_DECLINED` that another holds valid;
  - an inviter signing two personal invites for one inbox id.

  The divergence is permanent: a message a reader has already refused stays refused, even once the conflicting record arrives. Only the inbox relationship of the party that equivocated is affected; no third party can cause it or gain from it.

### Admission after an accepted shared invite

The owner's install writes the `member add` itself when it accepts the invitee's acceptance, and again at boot for any acceptance accepted before a crash. It does so only while `admissionDue` (`src/state.js`) holds:

- the invite's effective response (the lowest record id among its responses) accepts;
- the invitee is not a current member;
- the invite was accepted on the owner's install after the invitee's last `member` record (acceptance seqs, both written by the owner). A re-signed or replayed acceptance of an invite that predates a removal admits nobody; a fresh invite does.

### Closing an inbox

Three human actions close an inbox for an install; none is an agent tool.

| Action | Who | Record | Effect |
|---|---|---|---|
| **Delete** | the owner of a shared inbox | `inbox-delete` `kind: shared` | the inbox closes on every install |
| **Revoke** | either party of an accepted personal inbox | `inbox-delete` `kind: personal` | the inbox is unregistered for both; a fresh personal invite (a new nonce, so a new inbox id) works afterwards |
| **Leave** | a member of a shared inbox, not its owner | `inbox-leave` to the owner | the owner writes the leaver's removal; the leaver may rejoin later like a first-time joiner |

**Recipients:** a shared delete goes to every fp the inbox's accepted and pending records name (`signer`, `to`, `member`: members past and present, invitees, requesters), and is served on the owner's directory route to anyone who pulls it. A revoke and a leave go to `to`.

**The owner's answer to a leave** (`leaveDue`, `src/state.js`): while the leaver is a current member and no `member` record naming it has `seq` > the leave's `epoch`, the owner writes exactly `removeMember`'s record (`keepHead`: the leaver's last message valid on the owner's install). A newer member record wins: a removal written first, or a re-admission written before a stale leave arrived. Written as the leave is accepted, and again at every transport start for a leave accepted before a crash.

**The purge** (`purgeInbox`, `src/engine.js`): every install that accepts a closing removes the inbox's records:

| Closing | Install | Removes (records with that `inbox`) | Keeps |
|---|---|---|---|
| shared delete | the owner | every one accepted before it, plus pending and refused ids | its own delete |
| shared delete | anyone else | all of them, the delete included | nothing |
| personal revoke | the revoker | every one accepted before it, plus pending and refused ids | its own revoke |
| personal revoke | the other party | all of them, the revoke included | nothing |
| own leave | the leaver | every one accepted before it, plus pending and refused ids | every `inbox-create` of the inbox (its directory row, so **Request to join** is offered again) and its own leaves |

- The purge also drops the inbox's outbox entries (the closing's own entry stays), its read cursor and served-log entries, and takes its route out of the interest, so the transport forgets its delivery position there ([transport.md → Interface](transport.md#interface)).
- **Purge list** (`purged.ndjson`): the ids of removed records whose route is not the inbox route (directory and mailbox records: creates, invites and answers, join requests and answers, leaves, deletes), plus the invite a revoke cites. `msg` and `member` records never go on it, so a rejoin can fetch them again.
- **Dead ids:** a shared delete's own entry and the `inbox-create` it removes are marked `dead`. A dead id blocks only that inbox id, which nobody can create again: a new shared inbox draws a fresh nonce, even with the same name. No other per-inbox marker exists.
- The install that signed a closing keeps it, so offline parties can still fetch it; nothing checks it, so it blocks nothing.
- **Afterwards:** after a Delete or Revoke, `read_messages`, `send_message` and `GET messages` refuse `INBOX_UNKNOWN` and `list_inboxes` omits the inbox; after a Leave the inbox is still known, so they refuse `NOT_MEMBER`, like a removed member.

**Records for a closed inbox are dropped on arrival**, silently (never accepted, pending or refused, nothing counted), by the first rule that holds:

1. it arrives on an inbox route no longer in this install's interest (the interest rule: `engine.ingest` admits a record only on a route of `interestOf`);
2. its id is on the purge list (`PURGED`);
3. its inbox is a dead shared inbox, or this owner's own kept delete names it (`DEAD_INBOX`);
4. it answers a purged invite or join request, or revokes a personal invite already purged here (`PURGED_DEPENDENCY`).

Rules 2–4 are `dropOnArrival` (`src/state.js`); rule 1 runs in `engine.ingest` only, never on this install's own records.

**Races and edges:**

- **Shared Delete on the file share:** an invite, join request, invite answer or leave the sync client delivers after the delete hits rule 3, so it never waits.
- **A message in flight during a Delete:** the owner drops it (rule 3) and relays nothing; the sender's outbox entry goes when the sender purges on the delete.
- **During a Leave:** the leaver drops its own owed messages for the inbox with its purge. A message already written or delivered is judged by the owner's removal `keepHead` ([Removal](#removal)).
- **During a Revoke:** dropped on arrival (rule 1); the sender purges its outbox entry on the revoke.
- **Leave vs member removal:** whichever member record the owner holds as newer wins (`leaveDue`). A removal before the leave arrives: the leave is accepted and no second removal is written. A re-admission written before a stale leave arrives: the member stays.
- **An open invite or join request for a deleted inbox:** the owner purges it; the invitee or requester drops it when the delete arrives. Accepting such an invite first sends an answer the owner drops (rule 3): nobody is admitted. **Request to join** is offered nowhere: the `inbox-create` is purged and dead.
- **A revoke that arrives before its invite** puts the cited invite on the purge list, so the invite is dropped by id when it arrives.
- **The owner leaving** is refused `OWNER_CANNOT_LEAVE`: it deletes instead.
- **Both parties revoke at once:** each purges on its own revoke and drops the other's (rule 4, through the cited invite).
- **Re-creation:** a new shared inbox, even with the same name, gets a new id; a new personal invite gets a new id; a leaver rejoins the **same** id through an ordinary join request or invite (`admissionDue` unchanged).
- **How an offline party learns of a closing:** on the file share at its next scan; on the network when it next has a session with the signer (its outbox on `peerOnline`, or a pull of the signer's directory route, which serves a kept shared delete). An invitee or requester with no session to the owner learns of a delete when it next meets the owner.
- **Seqs survive a purge:** an acceptance seq is never reused (`seq.json` keeps the highest one assigned), and the head a peer pulls against never moves back.

### Names

- **The directory** is in memory only (`src/directory.js`): the latest verified announce per fingerprint, by `ts`, record id breaking ties, fed by every route (session pushes, hub rosters, share files, card imports, `identities.json` at boot, this install's own announce). Announces never enter `accepted.ndjson`, `pending.ndjson` or `rejected.ndjson`.
- **What persists:** `identities.json` keeps the current announce of every identity this install keeps (a card a human imported, or any fp an accepted record names as `signer`, `to` or `member`), so contacts' and counterparties' names survive a restart; a stranger's does not. This install's own announce is not stored: `settings.announced` is, and the announce is re-signed from it at every boot.
- **Pinning:** `pins.json` maps name → fingerprint. A name is pinned the first time this install shows it, **for this install and the identities it keeps only**: a stranger's name is judged in memory (against the pins and the memory directory) and never written; it pins once the stranger becomes a counterparty (first key wins).
- **Pinned to another key** → that identity is not shown: `NAME_TAKEN`.
- **Unpinned, two or more claimant keys** → none shown: `NAME_CONFLICT`. This closes the backdated-`ts` race.
- **Own name:** setting or announcing a name pinned here to another key, or claimed by another key, is refused (`NAME_TAKEN`, `NAME_CONFLICT`).
- An identity whose name is not shown still appears by fingerprint wherever it is a sender or member (name `null`).

## Routes and the share layout

A route says where a record travels: `{kind:'directory'}`, `{kind:'mailbox', fp}`, `{kind:'inbox', id}`. `routeFor(payload)` (`src/records.js`) gives each type's route (table above).

**Route binding** (the engine, for every transport): the record arrived on `routeFor(payload)`, and from writer `payload.signer`, except for the owner relay (table below). With the signature covering `inbox` and `to`, this is what rejects a record replayed into another inbox, mailbox, writer subdir or session.

| Transport | `writer` is |
|---|---|
| File share | the fingerprint subdir the file sits in |
| Direct (a listener or a connection's peer session) | the frame's `from`: an identity the remote proved on that session (any other `from` closes the session) |
| Hub stream | the same: the frame's `from`, proven by the remote **endpoint** in the handshake tunneled through the hub stream. The hub attests nothing |
| Contact-card import | the announce's own signer. Only an `announce` is accepted this way (`CARD_INVALID` otherwise); into memory and `identities.json` only |
| Hub roster (`peer.rec`) | the announce's own signer, which must be the fp the roster names. Announces only, into memory only |
| Owner relay | the proven `from` (as above), which may differ from `payload.signer` only for a `msg` on a shared inbox whose owner, by the reader's own state, is `writer` (`mayRelay`, `src/state.js`). Any other mismatch is `ROUTE_MISMATCH` |

### File share (`<shareDir>/code-inbox/v1/`, `SHARE_ROOT`)

```
directory/<signerFp>/<ts13>-<rand32hex>.rec
mailbox/<toFp>/<signerFp>/<ts13>-<rand32hex>.rec
inboxes/<inboxId>/<signerFp>/<ts13>-<rand32hex>.rec
files/<inboxId>/<signerFp>/<sha256>               a file the signer's message in that inbox carries, published whole
files/<inboxId>/<signerFp>/.part-<sha256>         the signer's copy in progress
```

- Files (`SHARE_FILES_DIR`, `PART_PREFIX`, `src/transport/fileShare.js`) are written only by their sender, under its own subdir, and unlinked by it once no valid message of that inbox on its install cites them (withdrawn). A reader takes a file only as a regular file of exactly the manifest's size, verifies its sha256, and never scans `files/` for records.

- A writer writes only below its own fingerprint subdir, by tmp + fsync + rename; tmp names start `.tmp-`. No file is ever rewritten.
- Before writing, the writer subdir must be a real directory (not a symlink) resolving inside the share; otherwise the action is refused `SHARE_UNSAFE` on its surface (REST 409, a coded MCP refusal) and the record is neither admitted locally nor queued.
- Readers skip writer subdirs and record files that are symlinks, and open files without following links.
- Readers offer only names matching `FILE_RE` (`^\d{13}-[0-9a-f]{32}\.rec$`, `src/transport/fileShare.js`) in subdirs that are a fingerprint. That skips tmp files and sync-client conflict copies.

## Endpoint wire format

Owned by `src/transport/frames.js` (framing, schemas, limits), `src/transport/handshake.js` (proofs), `src/transport/greeting.js` (the first hello exchange of an outbound connection) and `src/transport/tcpSession.js` (phases, timeouts). The same frames run on a direct TCP connection and inside a hub stream. Behaviour on top of it: [transport.md → Network endpoint](transport.md#network-endpoint-srctransportnetworkjs-endpointjs).

### Framing

- Every frame: a 4-byte unsigned big-endian **length word**, then that many bytes. With bit 31 clear (`BINARY_FLAG`, `wire/spec.json` → `frames`) the body is UTF-8 JSON: one object with a string `t`. With bit 31 set the frame is **binary**: its length is the low 31 bits, and its body raw bytes whose layout the link defines (on a hub link, `data`: [Hub link wire format](#hub-link-wire-format)).
- A decoder has a JSON limit and a binary limit (`createDecoder({maxFrame, binaryMax})`, `setMax`, `setBinaryMax`). A binary limit of 0, the default, refuses every binary frame (`LIMIT`). An endpoint session takes one binary frame, the file channel's `fdata`, and only once ready: its binary limit is then `FILE_DATA_ID_BYTES` + `fileChunkBytes` ([File channel](#file-channel)), 0 before.
- A length above the current phase's limit closes the connection as soon as the 4 header bytes arrive, before any body is buffered. A zero length, invalid JSON, an unknown `t`, a frame the phase does not allow, or any schema failure closes the session, after `bye {reason}` where possible.
- Every frame is checked against an exact schema: exactly the keys listed, fingerprints matching `FP_RE`, routes passing `isRoute`, ids and seqs safe integers, bounded arrays, record bytes as canonical base64url decoding to 1..`RECORD_MAX_BYTES` bytes.

| Constant | Where | Bounds |
|---|---|---|
| `TCP_HELLO_FRAME_MAX` | `wire/spec.json` → `frames.js` | every frame before the session is ready |
| `TCP_FRAME_MAX` | `frames.js` | every frame after |
| `TCP_BATCH_BYTES` | `frames.js` | record bytes a server packs into one `recs` |
| `TCP_MAX_IDENTITIES` | `wire/spec.json` → `frames.js` | ids in one `prove`; identities on one endpoint |
| `TCP_PULL_ROUTES_MAX` | `frames.js` | routes in one `pull` / `recs` |
| `TCP_HANDSHAKE_MS` | `wire/spec.json` → `tcpSession.js` | the whole handshake (and an outbound connection's greeting); then the connection is destroyed |
| `TCP_FRAME_MS` | `wire/spec.json` → `tcpSession.js` | a post-ready frame, from its first byte to its last |
| `TCP_PING_MS`, `TCP_IDLE_MS` | `wire/spec.json` → `tcpSession.js` | keepalive interval; nothing received for this long closes |
| `TCP_REQUEST_MS` | `tcpSession.js` | a `pull` without its answer fails |
| `TCP_INBOUND_QUEUE`, `TCP_WRITE_BUFFER_MAX` | `tcpSession.js` | frames queued before the socket pauses; unflushed bytes before it is destroyed |

### Hello

`{t:'hello', v, nonce, kind}`: `v` is `HELLO_VERSION` (`wire/spec.json` → `frames`; any other version is `PROTOCOL`, so a peer or hub of an older version fails at the hello, never mid-stream); `nonce` is 32 random bytes as 64 lowercase hex; `kind` is in `HELLO_KINDS`: `endpoint` (every install: listener, dialer, hub client, inside hub streams) or `hub` (a hub). Who accepts what:

| Receiver | Accepts |
|---|---|
| An endpoint session (`parseFrame`) | only `kind: 'endpoint'`: a listener refuses a hello claiming to be a hub (`bye PROTOCOL`) |
| The hub (`parseHubFrame(…, 'hub', …)`) | only `kind: 'endpoint'` |
| The greeting (`parseGreeting`) | either: it tells a connection what answered |

**The greeting** (`greet`, an outbound connection): send `hello` (kind `endpoint`) at once; read the first frame, which must be a `hello` of `HELLO_VERSION` and a known kind (anything else: `CONNECTION_PROTOCOL`, after `bye PROTOCOL` unless the far end sent a `bye`; nothing within `TCP_HANDSHAKE_MS`: `CONNECTION_TIMEOUT`). It then pauses the socket and hands over `{kind, myNonce, peerNonce, rest}`: an `endpoint` far end gets an untargeted `dial` session, a `hub` far end a hub-link client; either starts as if the far hello had just arrived (the dialer sends `prove`, the client `register`), pushes `rest` (bytes after the hello) and resumes the socket.

### Handshake

`PROOF_DOMAIN` = `"code-inbox/tcp-proof/v1\0"` (distinct from the record domain `"code-inbox/v1\0"`).

```
proofBytes(role, proverNonce, verifierNonce, bound) = PROOF_DOMAIN ‖ utf8(JSON.stringify([role, proverNonce, verifierNonce, bound]))
  role  = "dial" | "accept" | "hub"
  bound = dial:   dialBound(target): the target fingerprint, or "" for an untargeted dial
          accept: the dialer's proven fingerprints, sorted, joined with ","
          hub:    ""
```

| Step | Dialer (D) | Acceptor (A) |
|---|---|---|
| 1 | `hello` (kind `endpoint`) with nonce nD; on a connection, the greeting sends it | on accept: `hello` (kind `endpoint`) with nonce nA |
| 2 | on A's hello: `{t:'prove', target, ids:[{key, sig}]}`, one per local identity, `sig` over `proofBytes('dial', nD, nA, dialBound(target))`. `target` is a fingerprint (a hub stream) or `null` (a connection: it names no one) | — |
| 3 | — | checks `target` is `null` or attached here, 1..`TCP_MAX_IDENTITIES` ids, each `key` 32 bytes whose `sig` verifies against that bound, no repeated key, none of A's own fingerprints. Failure: `bye PROOF`, close; **A has signed nothing**. Success: `{t:'prove', ids:[…]}` over `proofBytes('accept', nA, nD, sortedDialerFps)` |
| 4 | checks A's ids the same way (role `accept`, bound = D's own sorted fingerprints), none of D's own, and, for a targeted dial, that `target` is among them. Failure: `bye PROOF`. Success: `{t:'ok'}` → **ready** | on `ok` → **ready** |

`key` is the raw Ed25519 public key and `sig` the signature, both base64url; a proven fingerprint is sha256 of `key`, as for records. An untargeted proof is never a targeted one, nor the reverse: the bound differs.

### Session frames (after ready)

`from` must be an identity the remote proved on the session (else `bye PROTOCOL`); `to` must be attached locally (else the frame is dropped and counted).

| `t` | Fields | Meaning |
|---|---|---|
| `rec` | `from, to, route, rec` | Push one record. Offered to `to` with writer `from` if `route` is in `to`'s interest; dropped and counted otherwise. On session ready (and on every Announce) each side pushes its announces this way, on the `directory` route. On a shared inbox, its owner pushes a co-member's `msg` this way with `from` = the owner ([transport.md → Owner relay](transport.md#owner-relay)) |
| `pull` | `id, from, to, routes:[{route, since}]` | Ask `to` for the records **`to` serves** on these routes with seq > `since`: its own, plus, on a shared inbox `to` owns, every record it accepted there, except the asker's own. Names only routes `to` could serve by the asker's own state ([transport.md → Announces, pulls and cursors](transport.md#announces-pulls-and-cursors)) |
| `recs` | `id, from, to, routes:[{route, status:'ok', recs:[{seq, rec}], more, head} \| {route, status:'denied'}]` | Answer to `pull`: `from` is the pull's `to`, only routes it asked for, seqs ascending: the server's acceptance seqs over what it serves on that route. A denied route is exactly `{route, status:'denied'}`: no `head`, so it reveals nothing of what the server holds. Routes the budget did not reach get `recs:[]`, `more:true`. `head` is the server's highest acceptance seq. The `directory` route serves `inbox-create` records only |
| `fget`, `fack`, `fend`, `fcancel`, binary `fdata` | [File channel](#file-channel) | The bytes of a file a message carries |
| `ping` / `pong` | — | Keepalive every `TCP_PING_MS` |
| `bye` | `reason`: `PROOF`, `PROTOCOL`, `DUPLICATE`, `LIMIT`, `STOP` | Sent before a deliberate close |

No frame asks about, or names, any identity other than the session's two proven parties: any other `t` is `bye PROTOCOL`. The records served on a shared inbox may be co-members' records, but only to a current member, who already sees the member list.

### File channel

The bytes of a file a message carries, from the message's signer (the only source) to a member who asks, inside an ordinary ready session: direct, or a hub stream. Owned by `src/transport/fileChannel.js` (serving, fetching, credit), `src/transport/frames.js` (schemas, `encodeFileData`, `parseFileData`) and `src/transport/tcpSession.js` (`writeBytes`, in-order delivery). Endpoint-only: no hub parses these frames.

| `t` | Encoding, fields | Direction | Meaning |
|---|---|---|---|
| `fget` | JSON: `id, from, to, route, msg, sha256, offset, credit` | fetcher → sender | Send `sha256`, the file of `to`'s message `msg` on `route`, from byte `offset`. `credit`: the bytes the sender may send before more are granted |
| `fack` | JSON: `id, from, to, credit` | fetcher → sender | `credit` more bytes may be sent: the fetcher has written that many |
| `fdata` | binary: `[length word: BINARY_FLAG + 4 + n][u32 big-endian id][n raw bytes]` | sender → fetcher | The next n bytes in order, 1 ≤ n ≤ `fileChunkBytes`. It names no identity: `id` is a transfer the session's fetcher opened. An `fdata` for no open transfer (it raced a cancel) is dropped and counted |
| `fend` | JSON: `id, from, to, status: 'ok' \| 'absent'` | sender → fetcher | `ok`: the last byte was sent. `absent`: not served: not offered now (never sent, deleted, withdrawn mid-transfer), another sha256, an offset past the end, or the fetcher may not read the route (`mayRead`). One status for all, saying nothing more |
| `fcancel` | JSON: `id, from, to` | fetcher → sender | Stop: the sender closes its file |

- **Fields:** `id` 1..`STREAM_ID_MAX`, chosen by the fetcher and unique on the session; `msg` by `ID_RE`; `sha256` by `SHA256_RE`; `offset` 0..`FILE_MAX_BYTES`; `credit` a safe integer ≥ 1; `route` passes `isRoute`. `from` proven and `to` attached, as every session frame; `fdata` is bound by its `id` instead. Frames arrive in order, so `fend ok` follows the last `fdata`.
- **Constants** (`fileChannel.js`, injectable through the endpoint's `limits` as `fileChunkBytes`, `fileWindowBytes`, `fileStallMs`): `FILE_DATA_ID_BYTES`; `FILE_CHUNK_BYTES` = `HUB_CHUNK_BYTES` − 4 − `FILE_DATA_ID_BYTES` (defined in `frames.js`), so one whole `fdata` frame is exactly one hub `data` payload; `FILE_WINDOW_BYTES`; `FILE_STALL_MS` = `TCP_REQUEST_MS`.
- **Credit:** the fetcher's first `credit` is at most `fileWindowBytes`. It acknowledges bytes only once its consumer has written them, in `fack`s of at least half a window. The sender never has more than `fileWindowBytes` sent and unacknowledged, whatever the fetcher grants. So a transfer has at most one window in flight anywhere: sender socket, hub buffers, a paused stream, the fetcher's queue.
- **The budget:** with W = `FILE_WINDOW_BYTES`, the file frames in flight are Wf = W + ⌈W / `FILE_CHUNK_BYTES`⌉ · 8; with the largest JSON frame beside them, E = Wf + `TCP_FRAME_MAX` must fit `TCP_WRITE_BUFFER_MAX`, and the same as hub `data` frames, H = E + ⌈E / `HUB_CHUNK_BYTES`⌉ · 8, must fit `HUB_WRITE_BUFFER_MAX` and `HUB_STREAM_BUFFER_MAX`. Pinned by "the file window and a full frame fit every per-stream buffer" (`tests/fileChannel.test.mjs`), computed from the exported constants. So neither hub needs to know about files.
- **Ending:** the fetcher gives up for now (`FILE_WAITING`, and `fcancel`) when its session closes or no `fdata` comes for `fileStallMs` while it has credit outstanding; the file store resumes by offset on the next session. `fend absent` is `FILE_ABSENT`. Leaving the fetch sends `fcancel`.
- **Wire overhead:** 8 bytes per chunk direct, 16 through a hub, plus one `fack` per half window back. Over WebSocket add the frame header: with `FILE_CHUNK_BYTES` one `fdata` frame is exactly one `WS_PAYLOAD_MAX` frame (10 header bytes), a hub `data` frame two. Pinned by "a file over a ws session costs at most 0.1% on the wire" (`tests/fileChannel.test.mjs`).
- **Over WebSocket** ([WebSocket carriage](#websocket-carriage)) the budget gains the framing, at most 14 bytes per `WS_PAYLOAD_MAX` of E and H, and still fits every buffer (the same budget test). The credit is unchanged: a tunnel between the parties buffers at most one window per transfer.

### Addresses

A connection address (`parseAddress` / `formatAddress`, `src/transport/addr.js`; vectors: `wire/vectors/addr.json` → `parseAddress`, run by Node only: hubs never dial) has four forms; the URL forms may carry `user:password@` before the host and `?query` after the path:

| Form | Carriage | Default port |
|---|---|---|
| `host:port` | raw TCP | none: the port is required (1–65535) |
| `ws://[user:password@]host[:port][/path][?query]` | [WebSocket](#websocket-carriage) over plain TCP | 80 |
| `wss://[user:password@]host[:port][/path][?query]` | WebSocket over TLS (verified against Node's default CA store; SNI = the host unless it is an IP literal; ALPN `http/1.1`); to skip verification use `wss+insecure://` | 443 |
| `wss+insecure://[user:password@]host[:port][/path][?query]` | as `wss://`, but the far end's certificate is **not** verified (chain, expiry, hostname: `rejectUnauthorized: false`); SNI and ALPN as `wss://`. `parseAddress` → `insecure: true` (`false` for every other form) | 443 |

- **Host:** a DNS name (`HOSTNAME_RE`), an IPv4 address or `[IPv6]`; never a wildcard literal for a connection (the listen host may be one).
- **Path:** `/` followed by RFC 3986 path characters only (`/` when absent). Refused: any other scheme (`http://`, `https://`), a fragment (never sent in HTTP, so never dropped silently), an empty host, port 0 or above 65535.
- **Query** (`parseAddress` → `query`: the raw text after `?`, `null` without, and always for `host:port`): one or more RFC 3986 query characters (`QUERY_RE`), kept as given (case and escapes untouched) and sent verbatim on the upgrade request. Without a path the resource is `/`, so `wss://host?q` is `wss://host/?q`. Refused: an empty query (`?` alone: it would give one target two spellings), a space, a non-ASCII character, `[`, `]` or a bad `%` escape.
- **Credentials** (`parseAddress` → `auth: {user, password}`, percent-decoded; `null` without, and always for `host:port`): sent as `Authorization: Basic` on the upgrade request ([WebSocket carriage](#websocket-carriage)). The userinfo is RFC 3986 userinfo characters only and splits at the first `:`, so a password may hold `:`; reserved characters are percent-encoded (`@` → `%40`). Refused: userinfo on `host:port`, no `:`, an empty user or password, a decoded `:` in the user, a decoded control character (U+0000–U+001F, U+007F), an escape that is not UTF-8, a second `@`, a raw `/`, `?`, `#`, space or non-ASCII character.
- **Masking:** the password and the query values exist only in `settings.json` and the upgrade request. Every address shown (`maskAddress`) has the password and each query value `SECRET_MASK` (`***`; names are kept and a part without `=` is masked whole: `?__hubauth=tok&x` → `?__hubauth=***&***`): `GET api/state` (`transport.connections[].address`, `directory[].presence[].address`), the `POST api/network` reply, and every refusal message. A save with an entry whose password or any query value is `***` keeps the saved connection with the same masked form and its real secrets; with none (or with a partly masked query, or a masked password over a clear query) it is `NETWORK_INVALID`, so `***` is never a real password (the decoded password is compared, so `%2A%2A%2A` is `***` too); a query value is not decoded, so `%2A%2A%2A` is a real value, and only a value or bare part that is exactly `***` counts as masked (`?a=foo=***` and `?a==***` are real values). Unparseable input in a message (`maskInput`) hides what follows the first `?` or `#` and any userinfo; a `?` or `#` before the last `@` hides everything after the scheme. To change a password or token, remove the connection and add it again.
- **Certificate verification** (`insecure`): only a `wss://` connection has TLS to verify, so `+insecure` is refused on any other scheme (`ws+insecure://`, `https+insecure://`) and without `//`. The flag is not a secret: `maskAddress` keeps the scheme, and the masked-entry restore (above) ignores it when matching and takes it from the entry given, so a save can flip it on a connection whose password or token is masked. A connection that fails verification shows `TLS_UNTRUSTED` ([transport.md → Connections](transport.md#connections)).
- **Duplicates:** two entries with one target (`targetKey`: the spelling without credentials, query and the `insecure` flag) are listed twice, whatever their credentials, query or flag (`wss://h/` and `wss+insecure://h/`).
- **One spelling** (`formatAddress`): a lowercased scheme (`wss+insecure` included) and host, IPv6 bracketed, the userinfo percent-encoded (every byte outside the unreserved characters and sub-delims, and outside `:` in the password, as uppercase `%XX`; case-sensitive), the port only when it is not the scheme's default, the path and query as given; `host:port` as `formatHostPort`. So `WSS://Foo.trycloudflare.com:443` is `wss://foo.trycloudflare.com/`. At most `ADDRESS_MAX_CHARS`, given and normalized.

### Contact card

`CARD_PREFIX` (`"code-inbox-card:v2:"`, `src/records.js`) followed by the base64url of an announce record's bytes. `decodeCard` trims the text, requires the prefix and canonical base64url of at most `RECORD_MAX_BYTES` bytes; the record then goes through `decodeRecord` and must be an `announce` signed by another identity (`CARD_INVALID` otherwise). A card says who someone is, never where: it gives no route.

## Hub link wire format

Owned by `src/transport/frames.js` (`parseHubFrame`, `parseHubData`, `encodeHubData`, `HUB_PHASES`, the `HUB_*` frame limits: `wire/spec.json` → `hubLink`) and `src/transport/hubConn.js` (phases, deadlines, keepalive). Behaviour on top of it: [hub.md](hub.md).

- **Framing:** as endpoint frames ([Framing](#framing)): the length word is checked against the phase's limit from the header. JSON frames: before `ok` the limit is `TCP_HELLO_FRAME_MAX`, after it `HUB_FRAME_MAX`. Binary frames are `data` only, and only after `ok` (binary limit `HUB_DATA_ID_BYTES` + `HUB_CHUNK_BYTES`; 0 before).
- **Exact schemas per receiving role:** the hub and the client each parse with their own table (`HUB_PHASES[role][phase]`), so a frame sent in the wrong direction, out of phase, with an unknown `t`, a missing or extra key, or any field failure is `bye PROTOCOL`.
- **Registration proof:** `sig` over `proofBytes('hub', clientNonce, hubNonce, '')` ([Handshake](#handshake)); the hub runs `verifyProofs` and answers a failure with `bye PROOF`. The hub signs nothing. A `hub` proof is never a `dial` or `accept` proof, and the reverse.

| Phase | Hub accepts | Client accepts |
|---|---|---|
| `hello` | `hello` (kind `endpoint`), `bye` | — (the greeting read the hub's hello) |
| `register` (hub) / `ok` (client) | `register`, `bye` | `ok`, `bye` |
| `ready` | `open`, `data`, `close`, `announce`, `ping`, `pong`, `bye` | `incoming`, `data`, `close`, `peer`, `gone`, `ping`, `pong`, `bye` |

| `t` | Fields | Meaning |
|---|---|---|
| `hello` | `v` (`HELLO_VERSION`, `wire/spec.json` → `frames`), `nonce`, `kind` | Both sides at once: the hub's says `hub`, the client's `endpoint` ([Hello](#hello)) |
| `register` | `ids:[{key, sig}]` (1..`TCP_MAX_IDENTITIES`) | Client → hub: proves every identity it serves |
| `ok` | — | Hub → client: registered, ready |
| `open` | `s` (odd), `to` (fp) | Client → hub: open stream `s` to the link that registered `to` |
| `incoming` | `s` (even) | Hub → client: a stream was opened to one of this link's fps. Names nobody |
| `data` | binary: `[length word: BINARY_FLAG + 4 + n][u32 big-endian s][n raw bytes]` | Either way: 1 ≤ n ≤ `HUB_CHUNK_BYTES` raw bytes of stream `s` (a body of `HUB_DATA_ID_BYTES` or fewer bytes, or `s` 0, is `PROTOCOL`). The hub forwards the bytes unchanged under the peer end's stream id; tunneled endpoint frames reassemble from them. A JSON frame with `t: 'data'` is `bye PROTOCOL`. On the wire a chunk of n bytes costs n + 8 |
| `close` | `s`, `reason` | Either way. Hub → client: `ABSENT` (no such registration), `GONE` (the peer's link went), `CLOSED` (the peer closed), `LIMIT` (a cap). Client → hub: `CLOSED` or `LIMIT` only |
| `announce` | `rec` (base64url, 1..`ANNOUNCE_MAX_BYTES` bytes) | Client → hub: this link's own announce for one of its registered fps; any number of times, latest wins. The hub checks it decodes, is an `announce` and is signed by an fp this link holds (`bye PROTOCOL` otherwise) |
| `peer` | `fp`, `rec` (base64url, or `null` while that link gave none) | Hub → client: `fp` is registered on another link, with that link's announce for it |
| `gone` | `fp` | Hub → client: `fp` is no longer registered |
| `ping` / `pong` / `bye` | as endpoint sessions | `bye` reasons: `PROOF`, `PROTOCOL`, `DUPLICATE` (a newer link registered one of these fps), `LIMIT`, `STOP` |

- **Stream ids** are per link, 1..`STREAM_ID_MAX` in every frame (`open`, `incoming`, `close`, `data`; outside it: `PROTOCOL`): odd ids are chosen by the client for streams it opens, even ids by the hub for streams it delivers, each counting up and never reused on a link. Reopening an id still open is `bye PROTOCOL`. A client whose next odd id would pass `STREAM_ID_MAX` leaves the link with `bye LIMIT` and reconnects; a hub whose next even id toward a target would pass it answers the opener `close LIMIT`.
- Inside a stream run the endpoint handshake (targeted: the dialer names the fp it opened the stream to) and session frames exactly as over a TCP socket ([Handshake](#handshake), [Session frames](#session-frames-after-ready)), with their own phase limits and deadlines.
- Deadlines and keepalive on the link: `TCP_HANDSHAKE_MS` for the registration, `TCP_FRAME_MS` for a partial frame, `TCP_IDLE_MS` of silence, `TCP_PING_MS` pings. Hub-side caps: [hub.md → Limits](hub.md#limits-wirespecjson).

## WebSocket carriage

Owned by `src/transport/ws.js` (Node: both ends) and `hub-py/code_inbox_hub/ws.py` (the Python hub: server end); constants in `wire/spec.json` → `ws`; vectors in `wire/vectors/ws.json` (hubs run the server-side rows). A listener or hub whose `proto` is `ws`, and a connection to a `ws://` or `wss://` address, carry the **unchanged** endpoint or hub-link byte stream ([Framing](#framing)) inside RFC 6455 binary messages. Everything above it (hello, handshake, frames, streams, the file channel) is the same; a tunnel that fronts HTTP(S) (cloudflared, Tailscale Funnel) can carry it.

- **Upgrade request** (client): `GET <path>[?<query>] HTTP/1.1`, `Host` (the port only when not the scheme's default), `Upgrade: websocket`, `Connection: Upgrade`, a random 16-byte `Sec-WebSocket-Key`, `Sec-WebSocket-Version: 13`, and `Authorization: Basic base64(utf8(user:password))` when the address has credentials; no `Origin`, subprotocol or extension. A server ignores any `Authorization` header (vector `request`: "an Authorization header is ignored"), as it ignores every unknown header.
- **Server answer:** `101 Switching Protocols` with `Sec-WebSocket-Accept` = base64(sha1(key + `WS_GUID`)). **Any path** is accepted (a tunnel may strip or add one); an offered extension or subprotocol is ignored, never answered.
  - **400** (`Connection: close`): not an HTTP/1.1 `GET` of an origin-form target (bytes that cannot start `GET ` are refused at once, so a raw TCP dialer's hello is answered immediately), a malformed header line, no blank line within `WS_HANDSHAKE_MAX` bytes, a missing, repeated or malformed `Sec-WebSocket-Key` (base64 of 16 bytes).
  - **426** with `Sec-WebSocket-Version: 13`: a `GET` without `Upgrade: websocket` and `Connection: upgrade` (a plain HTTP request), or a version other than `13`.
- **Client check:** the answer must be HTTP (refused from its first bytes otherwise: a raw TCP listener's hello), status `101`, upgrade to websocket, carry the right accept, and name no extension or subprotocol. Anything else (a tunnel's `502` while the origin is down included) is `WS_UPGRADE`, naming the status line or the reason.
- **Writes before the upgrade completes** (the acceptor's immediate `hello`, the greeting's) are queued in order and sent right after it. The upgrade has no deadline of its own: the caller's handshake deadline (`TCP_HANDSHAKE_MS`) covers TLS, the upgrade and the hello.
- **Data:** each write becomes binary FIN frames of at most `WS_PAYLOAD_MAX` payload bytes, so every frame is its own message; **message boundaries carry no meaning** (the length-prefixed framing inside re-frames). A client masks every frame with a fresh 4-byte key; a server never masks. A receiver takes binary and continuation frames (a fragmented message is accepted) and emits each payload as it arrives.
- **Control frames:** a ping is answered with a pong carrying its payload; a pong is ignored; a close is echoed (code 1000 when it carried none), then the TCP connection ends. A deliberate close sends close 1000 first. Keepalive is the inner `ping` every `TCP_PING_MS`; the carriage sends no pings of its own.
- **Refusals** (close frame, then the connection is destroyed): `WS_LIMIT` (close 1009): a payload over `WS_PAYLOAD_MAX`, judged from the header before any payload is buffered (a 64-bit length with its top bit set included). `WS_PROTOCOL`: a text frame (close 1003), reserved bits set, an unknown opcode, an unmasked frame to a server or a masked one to a client, a fragmented control frame or one over 125 bytes, a close of one byte, a continuation with no message open, a new data frame inside a fragmented message (close 1002).

| Constant (`wire/spec.json` → `ws`) | Value's role |
|---|---|
| `WS_GUID` | RFC 6455's accept GUID |
| `WS_PAYLOAD_MAX` | the largest frame payload either side sends or accepts |
| `WS_HANDSHAKE_MAX` | bytes of an upgrade head (request or response), its blank line included |

## REST routes

All under the backend root; the page calls them relative (`api/...`). Every HTTP answer carries the CSP (`CSP`, `src/http.js`), `nosniff`, `no-referrer` and `no-store`; the bare 400 for a request Node cannot parse (`clientError`) carries only the CSP and `nosniff`. A malformed percent-escape in a path segment is 400 `BAD_REQUEST`.

**Request guard, every POST:** a browser's `Sec-Fetch-Site` must be `same-origin` or `none`; without that header, an `Origin` is refused (403 `FORBIDDEN`). Then `Content-Type: application/json` (415 `UNSUPPORTED_MEDIA_TYPE`). A request body over `MAX_REQUEST_BYTES` is 413 `PAYLOAD_TOO_LARGE`.

**File upload** (`POST api/inboxes/:id/files`, a raw route in `src/http.js`): the same `Sec-Fetch-Site`/`Origin` guard (403), then `Content-Type: application/octet-stream` exactly (415). A `Content-Length` over the cap (`FILE_MAX_BYTES`) is 413 `FILE_TOO_LARGE` before a byte is read; a body that streams past it is 413 `FILE_TOO_LARGE` as soon as it does. Any refusal answers with `Connection: close` and drops the unread rest of the body. A body that sends nothing for `UPLOAD_STALL_MS` (`src/http.js`; an idle limit, not a total one) ends the request (`UPLOAD_STALLED`): the connection is closed and the partial upload removed. Only the body is watched: once it has all arrived, the request is answered however long the send then takes. This server sets no request timeout (`requestTimeout = 0`); cc's own server, in front of it, keeps Node's default `requestTimeout`, so an upload through cc's page must arrive whole within it (README → Known limitations).

**Refusals** are `{error, code}`; the HTTP status per code is `STATUS` in `src/routes.js` (an unlisted code is 409, an unexpected failure 500 `INTERNAL`).

| Route | Body | Answer |
|---|---|---|
| `GET api/health` | — | `{ok: true}` |
| `GET api/state` | — | `{identity, transport, directory, sharedInboxes, invites, joinRequests, inboxes, diagnostics, notify}` (shapes: `frontend/src/types.ts` `State`). **`transport`** = `{kind, configured, dir, listen, listening, connections, card, error, outboxError}`: `kind` is `file-share`, `network` or null; `listen` the saved listener (`{host, port}`, `{host, port, proto: 'ws'}` for a WebSocket listener, or null); `listening` where it is bound while up (the same shape, else null); `connections` one row per configured connection (addresses masked: [Addresses](#addresses)), `{address, kind: 'peer'\|'hub'\|null, state: 'connecting'\|'up'\|'waiting'\|'idle'\|'stopped', peers: [{fp, name}], error: {code, message}\|null}` (the saved list with `state: 'connecting'` while no transport runs; codes: [transport.md → Connections](transport.md#connections)); `card` this install's current announce as a contact card (or null); `error` `{code, message}` when the stored transport was invalid at boot (`NETWORK_INVALID`, `SHARE_INVALID`, `SHARE_UNSAFE`, `TRANSPORT_INVALID`) or the listener could not start (`LISTEN_FAILED`); `outboxError` `{code, message}` of the latest send failure still holding writes in the outbox (`diagnostics.outbox`), else null. **`directory`** = every shown identity but this install, strangers included: `[{fp, fingerprint, name, contact: boolean, presence: [{via: 'direct'\|'hub', address: string\|null}]}]` (`presence`: its ready sessions, `address` the connection's or null for one accepted on the listener, and each hub whose roster has it; empty when not reachable now). **`notify`** = `{operators: [{id, name, startPrompt, sessionId, step, owed, lastDelivery, lastError}], assignments: {inboxId: operatorId}, defaultOperator}`: `sessionId` the operator's remembered conductor (null before its first delivery), `step` what the conductor is still owed (`title`, `prompt` or null), `owed` the messages routed to it and not yet announced |
| `GET api/inboxes/:id/messages` | — | `{inbox, messages: [{id, seq, sender: {fp, name}, ts, body, file}]}`: every valid message, in acceptance order. `file` is null or `{name, size, sha256, state, have, error, publish}`: `state` as in [File states](#file-states), `have` the bytes this install has, `error` a code when `unavailable` or `failed` (else null), `publish` for this install's own file the transport's copy progress `{have, size, error}` while it is not fully published (the file share), else null |
| `GET api/inboxes/:id/messages/:msg/file` | — | The file's bytes: 200, `Content-Type: application/octet-stream`, `Content-Length`, `Content-Disposition: attachment; filename="<ASCII fallback>"; filename*=UTF-8''<the exact name, percent-encoded>` (`contentDisposition`, `src/http.js`; the fallback replaces non-ASCII, `"` and `\` with `_`). `INBOX_UNKNOWN` 404, `NOT_MEMBER` 409, `MESSAGE_UNKNOWN` 404 (no valid message with that id in the inbox), `FILE_NONE` 409 (the message has no file), `FILE_NOT_HELD` 404 |
| `GET api/sessions` | — | `{sessions: [{operatorId, sessionId, status, displayStatus, live}]}`: one row per operator with a remembered conductor, joined to cc's instance list (a session cc does not list: `status` and `displayStatus` null, `live` false; `live` follows `status`, not `displayStatus`); 503 `CONDUCTOR_UNAVAILABLE` without cc |
| `POST api/identity` | `{name}` | `{name}` |
| `POST api/share` | `{dir}` | `{shareDir}`; makes the file share the transport. `SHARE_INVALID` 400 |
| `POST api/network` | `{listen: {host?, port?, proto?} \| null, connections: [address, …]}` (either may be absent: no listener, no connections; `proto` `tcp` (default) or `ws`; an address is `host:port`, `ws://…`, `wss://…` or `wss+insecure://…`: [Addresses](#addresses)) | `{listen, connections, listening}` (normalized: `listen` without `proto` for `tcp`, addresses in their one spelling and masked; an entry with a `***` password or query value keeps the matching saved connection's secrets, else `NETWORK_INVALID`); saves the whole config and makes network mode the transport (`resolveNetworkConfig`). `NETWORK_INVALID` 400, `LISTEN_FAILED` 409 (no transport is configured after it). Starting never fails because a connection is unreachable: it keeps reconnecting |
| `POST api/contacts` | `{card}` | `{fp, name, shown}`: the imported identity. `CARD_INVALID` 400 |
| `POST api/announce` | `{}` | `{id}` |
| `POST api/invites` | `{to}` (fingerprint) | `{id, inbox}` |
| `POST api/invites/:id/respond` | `{accept: boolean}` | `{id}` |
| `POST api/inboxes` | `{name}` | `{id}` (the new shared inbox) |
| `POST api/inboxes/:id/invites` | `{to}` | `{id}` |
| `POST api/inboxes/:id/join` | `{}` | `{id}` |
| `POST api/join-requests/:id/respond` | `{accept: boolean}` | `{id}` (a `member` record or a `join-response`) |
| `POST api/inboxes/:id/members/:fp/remove` | `{}` | `{id}` |
| `POST api/inboxes/:id/delete` | `{}` | `{id}`: the owner's Delete of a shared inbox, or a party's Revoke of an accepted personal one. `TRANSPORT_UNCONFIGURED` 409, `INBOX_UNKNOWN` 404, `NOT_OWNER` 403 (shared, not the owner), `NOT_MEMBER` 409 (personal, not a party of an accepted inbox) |
| `POST api/inboxes/:id/leave` | `{}` | `{id}`: a member leaves a shared inbox. `TRANSPORT_UNCONFIGURED` 409, `INBOX_UNKNOWN` 404, `NOT_MEMBER` 409, `BAD_REQUEST` 400 (a personal inbox is revoked, not left), `OWNER_CANNOT_LEAVE` 409 |
| `POST api/inboxes/:id/messages` | `{body}` | `{id, inbox}`. Refusals as `send_message`: `NOT_MEMBER` 409, `INBOX_UNKNOWN` 404, `TRANSPORT_UNCONFIGURED` 409, `SHARE_UNSAFE` 409, `BAD_REQUEST` 400 (not a non-empty string), `BODY_TOO_LARGE` 413 |
| `POST api/inboxes/:id/messages/:msg/file/fetch` | `{}` | `{state, have, error}`: requests the file from its sender, as `fetch_file`. `INBOX_UNKNOWN` 404, `NOT_MEMBER` 409, `MESSAGE_UNKNOWN` 404, `FILE_NONE` 409 |
| `POST api/inboxes/:id/messages/:msg/file/delete` | `{}` | `{state}`: deletes this install's copy of the file (and stops its fetch); for this install's own file it is also withdrawn from receivers that have not fetched it. The bytes are shared by every message citing the same sha256. Nothing is remembered: a receiver can fetch its copy again; a sender's own file, which it never fetches, stays `none`. Refusals as fetch |
| `POST api/inboxes/:id/files?name=<percent-encoded name>` | the file's raw bytes (`application/octet-stream`) | `{id, inbox, file: {name, size, sha256}}`: a file message with an empty body. `TRANSPORT_UNCONFIGURED` 409, `INBOX_UNKNOWN` 404, `NOT_MEMBER` 409 and `FILE_NAME_INVALID` 400 (the name absent or outside the rule) are refused before the body is read; `FILE_TOO_LARGE` 413; `SHARE_UNSAFE` 409 |
| `POST api/operators` | `{name, startPrompt}` | `{operator: {id, name, startPrompt}}`. `BAD_REQUEST` 400 (wrong types), `OPERATOR_INVALID` 400, `OPERATOR_NAME_TAKEN` 409 |
| `POST api/operators/:id/update` | `{name?, startPrompt?}` | `{operator}`; absent fields are kept. As above, plus `OPERATOR_UNKNOWN` 404 |
| `POST api/operators/:id/activate` | `{}` | `{operatorId, sessionId, spawned, prompted, count}`: delivers owed mail now, else starts, titles and primes a conductor; `prompted: false` when a live, primed conductor had nothing owed. `OPERATOR_UNKNOWN` 404, `CONDUCTOR_RESTORING` 409, `CONDUCTOR_UNAVAILABLE` 503, `SPAWN_REFUSED` / `TITLE_REFUSED` / `PROMPT_REFUSED` 502 |
| `POST api/operators/:id/delete` | `{}` | `{id}`. `OPERATOR_UNKNOWN` 404, `OPERATOR_IN_USE` 409 (the default, or an assigned inbox this install belongs to) |
| `POST api/inboxes/:id/operator` | `{operatorId: string \| null}` | `{inbox, operatorId}`; null clears the assignment (the inbox follows the default). `BAD_REQUEST` 400, `INBOX_UNKNOWN` 404, `OPERATOR_UNKNOWN` 404 |
| `POST api/default-operator` | `{operatorId: string \| null}` | `{defaultOperator}`. `BAD_REQUEST` 400, `OPERATOR_UNKNOWN` 404 |
| `POST api/mcp` | cc's tool call | below |

The page's static files: `/` (and `/index.html`) and `/assets/<name>.(js\|css\|svg\|woff2\|mjs\|py)` from `frontend/dist` (`.mjs` and `.py`, the [hub downloads](hub.md#running-the-hub), as `application/octet-stream`). An unbuilt UI answers 503 plain text. The page loads cc's `pluginBridge.js` and `pluginTheme.css` relatively (`../../pluginBridge.js`, `../../pluginTheme.css`), so they resolve under whatever URL prefix cc serves the page at. Standalone, `/pluginBridge.js` and `/pluginTheme.css` answer 404.

## MCP tools

cc POSTs `{tool, arguments, caller, format}` to `api/mcp`; every well-formed call answers HTTP 200 with one of:

- `format: "json"` → `{structured}`, valid against the tool's `outputSchema` in `conductor.plugin.json`;
- `format: "text"` (or absent) → `{text}`;
- a refusal → `{error, code}`: the engine's code, `TOOL_UNKNOWN`, `FORMAT_UNKNOWN`, `BAD_REQUEST`, or `INTERNAL`.

| Tool | Input | json output |
|---|---|---|
| `list_inboxes` | — | `{inboxes: [{id, kind, name, members: [{fp, name}], unread}]}` |
| `read_messages` | `inbox` (required), `after`, `limit` (1–`READ_LIMIT_MAX`, default `READ_LIMIT_DEFAULT`), `markRead` (default true) | `{inbox, notice, messages: [{id, seq, sender: {fp, name}, ts, body, file: {name, size, sha256}\|null, untrusted: true}], cursor}` |
| `send_message` | `inbox` (required); `body`; `path` (an absolute local path). `body` is required without `path`, optional with it | `{id, inbox}`, plus `file: {name, size, sha256}` when `path` was given |
| `fetch_file` | `inbox`, `message` (both required) | `{inbox, message, file: {name, size, sha256}, state, have, error, path}` |

- **Refusals of `read_messages` and `send_message`:** `INBOX_UNKNOWN` for an inbox this install does not know, a deleted or revoked one included; `NOT_MEMBER` for one it knows but is not a party or member of, a removed member's or a leaver's included.
- **`read_messages.file`** is the manifest only: never what this install holds of the file, its bytes or a path.
- **`send_message` with `path`:** one message carrying the file and `body` (empty when absent); the file's name is the path's last segment. Refused, after `TRANSPORT_UNCONFIGURED`, `INBOX_UNKNOWN`, `NOT_MEMBER` and `BAD_REQUEST`/`BODY_TOO_LARGE` for the body: `FILE_PATH_INVALID` (not a string or not absolute; does not resolve; resolves, through any symlinks, to the data dir or inside it; once opened, not a regular file (a FIFO or device included, refused without blocking) or the same file (device and inode) as one under the identity dir, so a hard link to the key), `FILE_TOO_LARGE` (over `FILE_MAX_BYTES`), `FILE_NAME_INVALID` (the last segment is not a valid file name); then `SHARE_UNSAFE` as any send.

- **`read_messages` without `after`:** messages from others with an acceptance seq above the read cursor. **With `after`:** every message above it, own included. `markRead` advances the cursor to the last one returned.
- **`fetch_file`** requests the message's file from its sender if nothing is requested yet and it is not held, and requests again one that is `unavailable` or `failed`; otherwise it only reports, so calling it again is how an agent follows a fetch. Fetching this install's own message only reports. Refused `INBOX_UNKNOWN`, `NOT_MEMBER`, `MESSAGE_UNKNOWN`, `FILE_NONE`. `state` as in [File states](#file-states).
- **`fetch_file.path`** is the absolute path of the stored file (`files/blobs/<sha256>` under the data dir) when `state` is `held`, else null. **It is read-only for agents:** writing, moving or deleting it corrupts the store. It is deleted when no valid message of this install's inboxes cites it (the message removed or invalidated, the inbox closed or left, membership ended) and by a human's Delete, and one path serves every message citing the same bytes. An agent that needs the file to last copies it elsewhere. The text view frames the file name like a body and says so.
- **Untrusted framing (text):** a fixed notice line (`UNTRUSTED_NOTICE`, `src/mcp.js`), then each body between `<<<UNTRUSTED-<nonce>` and `UNTRUSTED-<nonce>>>>`. A message's file is a line `file: <name> (<size> bytes, sha256 <hex>)` inside the same frame, before the body: the name is peer-chosen. The nonce is random for each response and redrawn if any body or file name contains it, so neither can close its frame.

### File states

| `state` | Meaning |
|---|---|
| `none` | Nothing requested (or deleted); this install's own file once deleted |
| `queued` | Requested; waiting for a fetch slot (`FILE_FETCHES_MAX`, one per sender) or a transport |
| `fetching` | Bytes are arriving; `have` grows |
| `waiting` | The sender is not reachable now, or has not published the file yet (`FILE_WAITING`); retried on its `peerOnline` and every `FILE_RETRY_MS` |
| `unavailable` | The sender does not serve it (`FILE_ABSENT`: withdrawn, or not its file); until fetched again |
| `failed` | `error` says why: `FILE_MISMATCH` (the bytes did not hash to the manifest; the partial copy is dropped and a new fetch starts over) or a local error code (the partial copy is kept and a new fetch resumes it) |
| `held` | This install holds the verified bytes |

A request is its partial copy (`files/partial/<msgId>`), so it survives a restart: every partial copy is `queued` again at boot and resumes from what it has. `unavailable` and `failed` live in memory only: after a restart a request whose partial copy was kept is simply `queued`, and one whose copy was dropped (`FILE_MISMATCH`) is `none`.

## cc routes used

Base URLs come from the child env cc sets (`CONDUCTOR_URL`, `CONDUCTOR_MCP_URL`), read on every call (`src/cc.js`).

| Route | Used for |
|---|---|
| `GET $CONDUCTOR_URL/api/instances` | Whether an operator's remembered conductor is live (a row with its `sessionId` whose `status` is not `exited` or `crashed`; `displayStatus` is display only), and the page's conductor status |
| `POST $CONDUCTOR_URL/api/instances` `{project: '.conduct', role: 'conductor', mode: 'bypassPermissions'}` | Starts an operator's conductor: a normal top-level session (not `pristine`, not `persistent`). 201 carries the new `sessionId`; any other answer is `SPAWN_REFUSED`. Has a `NOTIFY_SPAWN_TIMEOUT_MS` deadline |
| `PUT $CONDUCTOR_URL/api/sessions/:sessionId/title` `{title}` | Sets the new conductor's title (the operator's name) before its first prompt. A refusal is `TITLE_REFUSED` |
| `POST $CONDUCTOR_MCP_URL/tools/send_prompt` `{sessionId, text, plugin: 'code-inbox'}` | The notification, anonymously, through the REST alias, marked by `plugin` as this plugin's and not the user's (a cc without the argument refuses the call), whatever the conductor is doing (into a busy one it steers the turn). Delivered when HTTP 200 carries no `ok: false`, `code` or `error` |

An operator's conductor is stored by its public `sessionId`, which stays the same across `/clear`, renewal, prune and a cc restart that resumes the session.
