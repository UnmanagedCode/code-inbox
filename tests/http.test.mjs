import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { BODY_MAX_BYTES } from '../src/records.js';
import { CSP, createServer } from '../src/http.js';
import { PAGE_HEADERS, captureLog, fakeCc, listen, makeInstall, makeNetwork, mcpCall, request, syncAll, tmpDir } from './helpers.mjs';

const hasSecurityHeaders = (r) => {
  assert.equal(r.headers['content-security-policy'], CSP, `CSP on ${r.status}`);
  assert.equal(r.headers['x-content-type-options'], 'nosniff', `nosniff on ${r.status}`);
};

function raw(port, text) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(text));
    let buf = '';
    s.on('data', (d) => { buf += d; });
    s.on('close', () => resolve(buf));
    s.on('error', () => resolve(buf));
  });
}

// Invariant: every answer, whatever its status, carries the CSP and nosniff (errors and malformed requests included).
test('CSP and nosniff on every status', async () => {
  const x = await makeInstall(null);
  const seen = new Map();
  const note = (r) => { hasSecurityHeaders(r); seen.set(r.status, true); };
  note(await x.rest('GET', '/api/health'));
  note(await x.rest('GET', '/api/nope'));
  note(await x.rest('PUT', '/api/health'));
  note(await x.rest('GET', '/'));
  note(await x.rest('GET', '/pluginBridge.js'));
  note(await x.rest('POST', '/api/announce', {}, { 'content-type': 'text/plain' }));
  note(await x.rest('POST', '/api/announce', {}, { ...PAGE_HEADERS, 'sec-fetch-site': 'cross-site' }));
  note(await x.rest('POST', '/api/announce', {}));
  note(await x.rest('POST', '/api/identity', { name: 'bad name' }));
  note(await x.rest('POST', '/api/inboxes/x/messages', { body: 'x'.repeat(300 * 1024) }));
  note(await x.rest('GET', '/api/inboxes/x/messages'));
  assert.deepEqual([...seen.keys()].sort(), [200, 400, 403, 404, 405, 409, 413, 415, 503].sort());
  const port = x.server.address().port;
  const bad = await raw(port, 'GARBAGE\r\n\r\n');
  assert.match(bad, /^HTTP\/1\.1 400/);
  assert.ok(bad.includes(`Content-Security-Policy: ${CSP}`) && bad.includes('X-Content-Type-Options: nosniff'));
  await x.close();
});

// Invariant: a mutating route only takes a JSON body (a browser's "simple" cross-site POST cannot send one).
test('a mutating route refuses a non-JSON body with 415', async () => {
  const x = await makeInstall(tmpDir());
  for (const type of [undefined, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
    const r = await x.rest('POST', '/api/inboxes', { name: 'team' }, type ? { 'content-type': type } : {});
    assert.equal(r.status, 415, String(type));
  }
  assert.deepEqual(x.engine.state().sharedInboxes, []);
  await x.close();
});

// Invariant: a mutating request from another site is refused; the page (same-origin) and server-side callers pass.
test('cross-site mutating requests are refused; same-origin and Origin-less ones pass', async () => {
  const x = await makeInstall(tmpDir());
  const json = { 'content-type': 'application/json' };
  for (const headers of [{ ...json, 'sec-fetch-site': 'cross-site' }, { ...json, 'sec-fetch-site': 'same-site' }, { ...json, origin: 'http://evil.example' }]) {
    const r = await x.rest('POST', '/api/identity', { name: 'mallory' }, headers);
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  assert.equal(x.engine.settings().name, null, 'nothing was changed');
  for (const headers of [{ ...json, 'sec-fetch-site': 'same-origin' }, { ...json, 'sec-fetch-site': 'none' }, json]) {
    const r = await x.rest('POST', '/api/identity', { name: 'alice' }, headers);
    assert.equal(r.status, 200, JSON.stringify(headers));
  }
  await x.close();
});

// Invariant: the host's own assets are cc's to serve; standalone they 404 and never fall through to the page.
test('host URLs answer 404 standalone', async () => {
  const x = await makeInstall(null);
  for (const p of ['/pluginBridge.js', '/pluginTheme.css', '/assets/../server.js', '/src/engine.js']) assert.equal((await x.rest('GET', p)).status, 404, p);
  await x.close();
});

// Invariant: an unbuilt UI answers 503 plain text; a built one serves its index.
test('an unbuilt UI answers 503; a built one serves index.html', async () => {
  const x = await makeInstall(null);
  const r = await x.rest('GET', '/');
  assert.equal(r.status, 503);
  assert.match(r.headers['content-type'], /^text\/plain/);
  await x.close();
  const dataDir = tmpDir();
  const { wire } = await import('../server.js');
  const dist = tmpDir();
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>t</title>');
  const app = await wire({ dataDir, distDir: dist, env: {}, log: { log() {}, warn() {}, error() {} } });
  const port = await listen(app.server);
  const ok = await request(port, { path: '/' });
  assert.equal(ok.status, 200);
  assert.match(ok.headers['content-type'], /^text\/html/);
  await app.close();
});

// Invariant: the built hub files are served only to be saved (octet-stream, nosniff); no other extension is, and
// neither is one outside assets/.
test('the hub files are served as downloads and nothing else new is served', async (t) => {
  const dist = tmpDir();
  fs.mkdirSync(path.join(dist, 'assets'));
  for (const f of ['assets/x.mjs', 'assets/x.py', 'assets/x.sh', 'assets/x.json', 'x.mjs', 'x.py']) fs.writeFileSync(path.join(dist, f), 'content\n');
  const { wire } = await import('../server.js');
  const app = await wire({ dataDir: tmpDir(), distDir: dist, env: {}, log: { log() {}, warn() {}, error() {} } });
  t.after(() => app.close());
  const port = await listen(app.server);
  for (const p of ['/assets/x.mjs', '/assets/x.py']) {
    const r = await request(port, { path: p });
    assert.equal(r.status, 200, p);
    assert.equal(r.headers['content-type'], 'application/octet-stream', p);
    assert.equal(r.text, 'content\n', p);
    hasSecurityHeaders(r);
  }
  for (const p of ['/assets/x.sh', '/assets/x.json', '/x.mjs', '/x.py']) assert.equal((await request(port, { path: p })).status, 404, p);
});

// Invariant: the page's routes drive every human operation end to end.
test('the REST routes drive the human operations', async () => {
  const cc = await fakeCc({ instances: [] });
  const shareDir = tmpDir('code-inbox-share-');
  const a = await makeInstall(null, { env: cc.env });
  const b = await makeInstall(null);
  const c = await makeInstall(null);
  const all = [a, b, c];
  const ok = async (x, method, p, body) => { const r = await x.rest(method, p, body); assert.equal(r.status, 200, `${method} ${p}: ${r.text}`); return r.json; };
  for (const [x, name] of [[a, 'alice'], [b, 'bob'], [c, 'carol']]) {
    await ok(x, 'POST', '/api/share', { dir: shareDir });
    await ok(x, 'POST', '/api/identity', { name });
    await ok(x, 'POST', '/api/announce', {});
  }
  await syncAll(all);
  const st = await ok(a, 'GET', '/api/state');
  assert.deepEqual(st.directory.map((d) => d.name).sort(), ['bob', 'carol']);
  assert.equal(st.identity.fp, a.fp);
  // personal: invite → accept
  const inv = await ok(a, 'POST', '/api/invites', { to: b.fp });
  await syncAll(all);
  await ok(b, 'POST', `/api/invites/${inv.id}/respond`, { accept: true });
  await syncAll(all);
  assert.deepEqual((await ok(a, 'GET', '/api/state')).inboxes.map((i) => i.id), [inv.inbox]);
  // shared: create → invite bob → bob accepts; carol requests → admitted; carol removed
  const { id: team } = await ok(a, 'POST', '/api/inboxes', { name: 'team' });
  await syncAll(all);
  const sinv = await ok(a, 'POST', `/api/inboxes/${team}/invites`, { to: b.fp });
  await syncAll(all);
  await ok(b, 'POST', `/api/invites/${sinv.id}/respond`, { accept: true });
  await ok(c, 'POST', `/api/inboxes/${team}/join`, {});
  await syncAll(all);
  const [req] = (await ok(a, 'GET', '/api/state')).joinRequests.incoming;
  await ok(a, 'POST', `/api/join-requests/${req.id}/respond`, { accept: true });
  await syncAll(all);
  const members = (x) => x.engine.listInboxes().find((i) => i.id === team)?.members.map((m) => m.name).sort();
  assert.deepEqual(members(c), ['alice', 'bob', 'carol']);
  await ok(a, 'POST', `/api/inboxes/${team}/members/${c.fp}/remove`, {});
  await syncAll(all);
  assert.deepEqual(members(b), ['alice', 'bob']);
  // operators: create, route an inbox, set the default, read it back
  const { operator } = await ok(a, 'POST', '/api/operators', { name: 'triage', startPrompt: 'Triage mail.' });
  await ok(a, 'POST', `/api/inboxes/${team}/operator`, { operatorId: operator.id });
  await ok(a, 'POST', '/api/default-operator', { operatorId: operator.id });
  const notify = (await ok(a, 'GET', '/api/state')).notify;
  assert.deepEqual([notify.operators.map((o) => o.name), notify.assignments, notify.defaultOperator], [['triage'], { [team]: operator.id }, operator.id]);
  assert.deepEqual((await ok(a, 'GET', '/api/sessions')).sessions, []);
  for (const x of all) await x.close();
  cc.close();
});

// Invariant: a human's message goes through the same send path as an agent's and shows in the inbox's list.
test('POST api/inboxes/:id/messages sends, answers {id, inbox}, and the message is listed', async () => {
  const { installs } = await makeNetwork(['alice', 'bob']);
  const [a, b] = installs;
  const { id: inbox } = await a.engine.createSharedInbox('team');
  const r = await a.rest('POST', `/api/inboxes/${inbox}/messages`, { body: 'typed by a human' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.json).sort(), ['id', 'inbox']);
  assert.equal(r.json.inbox, inbox);
  const list = await a.rest('GET', `/api/inboxes/${inbox}/messages`);
  assert.deepEqual(list.json.messages.map((m) => [m.id, m.body, m.sender.name]), [[r.json.id, 'typed by a human', 'alice']]);
  for (const x of installs) await x.close();
});

// Invariant: the REST route and send_message refuse the same input with the same code (one send path, no drift);
// the route owns only the HTTP status.
test('the messages route and send_message refuse the same inputs with the same codes', async () => {
  const { installs } = await makeNetwork(['alice', 'bob']);
  const [a, b] = installs;
  const { id: foreign } = await a.engine.createSharedInbox('team');
  const { id: own } = await b.engine.createSharedInbox('mine');
  await syncAll(installs);
  const lonely = await makeInstall(null);
  const cases = [
    { what: 'a non-member inbox', x: b, inbox: foreign, body: 'hi', code: 'NOT_MEMBER', status: 409 },
    { what: 'an unknown inbox', x: b, inbox: 'f'.repeat(32), body: 'hi', code: 'INBOX_UNKNOWN', status: 404 },
    { what: 'no transport', x: lonely, inbox: own, body: 'hi', code: 'TRANSPORT_UNCONFIGURED', status: 409 },
    { what: 'an oversize body', x: b, inbox: own, body: 'x'.repeat(BODY_MAX_BYTES + 1), code: 'BODY_TOO_LARGE', status: 413 },
    { what: 'an oversize escaped body', x: b, inbox: own, body: '\u0001'.repeat(BODY_MAX_BYTES), code: 'BODY_TOO_LARGE', status: 413 },
  ];
  for (const c of cases) {
    const viaRest = await c.x.rest('POST', `/api/inboxes/${c.inbox}/messages`, { body: c.body });
    const viaTool = await mcpCall(assert, c.x.mcp, 'send_message', { inbox: c.inbox, body: c.body }, 'json');
    assert.equal(viaRest.json.code, c.code, `REST: ${c.what}`);
    assert.equal(viaTool.code, c.code, `MCP: ${c.what}`);
    assert.equal(viaRest.status, c.status, c.what);
  }
  for (const x of [...installs, lonely]) await x.close();
});

// Invariant: the guard covers the messages route too.
test('the messages route refuses non-JSON (415) and cross-site (403) requests', async () => {
  const { installs } = await makeNetwork(['alice']);
  const [a] = installs;
  const { id: inbox } = await a.engine.createSharedInbox('team');
  assert.equal((await a.rest('POST', `/api/inboxes/${inbox}/messages`, { body: 'x' }, { 'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' })).status, 415);
  assert.equal((await a.rest('POST', `/api/inboxes/${inbox}/messages`, { body: 'x' }, { ...PAGE_HEADERS, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.deepEqual(a.engine.messages(inbox), []);
  await a.close();
});

// Invariant: a malformed percent-escape in a route parameter is the caller's error (400), never a server fault.
test('a malformed percent-escape in a route parameter answers 400', async () => {
  const x = await makeInstall(tmpDir());
  for (const [method, p] of [['GET', '/api/inboxes/%E0%A4%A/messages'], ['POST', '/api/invites/%ZZ/respond']]) {
    const r = await x.rest(method, p, method === 'POST' ? { accept: true } : undefined);
    assert.equal(r.status, 400, p);
    assert.equal(r.json.code, 'BAD_REQUEST');
    hasSecurityHeaders(r);
  }
  await x.close();
});

// Invariant: a share this install must not write to refuses the action on both surfaces (SHARE_UNSAFE), and the
// refused message is neither shown locally nor queued for a retry.
test('a symlinked writer subdir refuses the send with SHARE_UNSAFE on REST and MCP, admitting nothing', async () => {
  const { shareDir, installs } = await makeNetwork(['alice']);
  const [a] = installs;
  const { id: inbox } = await a.engine.createSharedInbox('team');
  const outside = tmpDir('code-inbox-outside-');
  const parent = path.join(shareDir, 'code-inbox', 'v1', 'inboxes', inbox);
  fs.rmSync(path.join(parent, a.fp), { recursive: true, force: true });
  fs.mkdirSync(parent, { recursive: true });
  fs.symlinkSync(outside, path.join(parent, a.fp));
  const viaRest = await a.rest('POST', `/api/inboxes/${inbox}/messages`, { body: 'hi' });
  assert.equal(viaRest.status, 409);
  assert.equal(viaRest.json.code, 'SHARE_UNSAFE');
  const viaTool = await mcpCall(assert, a.mcp, 'send_message', { inbox, body: 'hi' }, 'json');
  assert.equal(viaTool.code, 'SHARE_UNSAFE');
  assert.deepEqual(a.engine.messages(inbox), []);
  assert.equal(a.engine.state().diagnostics.outbox, 0);
  assert.deepEqual(fs.readdirSync(outside), []);
  await a.close();
});

// Invariant: the network and contact routes map the engine's refusals onto their statuses; a send with no transport
// at all is TRANSPORT_UNCONFIGURED.
test('POST api/network and POST api/contacts answer their codes', async (t) => {
  const a = await makeInstall(null);
  const b = await makeInstall(null);
  const busy = net.createServer();
  await new Promise((r) => busy.listen(0, '127.0.0.1', r));
  t.after(async () => { for (const x of [a, b]) await x.close(); busy.close(); });
  const send = await a.rest('POST', `/api/inboxes/${'e'.repeat(32)}/messages`, { body: 'hi' });
  assert.deepEqual([send.status, send.json.code], [409, 'TRANSPORT_UNCONFIGURED']);
  const bad = await a.rest('POST', '/api/network', { listen: null, connections: ['0.0.0.0:5'] });
  assert.deepEqual([bad.status, bad.json.code], [400, 'NETWORK_INVALID']);
  const badPort = await a.rest('POST', '/api/network', { listen: { port: 70000 } });
  assert.deepEqual([badPort.status, badPort.json.code], [400, 'NETWORK_INVALID']);
  const taken = await a.rest('POST', '/api/network', { listen: { port: busy.address().port } });
  assert.deepEqual([taken.status, taken.json.code], [409, 'LISTEN_FAILED']);
  const ok = await a.rest('POST', '/api/network', { listen: { port: 0 }, connections: [] });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.listen, { host: '127.0.0.1', port: 0 });
  assert.equal(ok.json.listening.host, '127.0.0.1');
  assert.equal((await a.rest('GET', '/api/state')).json.transport.kind, 'network');
  const garbage = await a.rest('POST', '/api/contacts', { card: 'not a card' });
  assert.deepEqual([garbage.status, garbage.json.code], [400, 'CARD_INVALID']);
  await b.rest('POST', '/api/network', { listen: { port: 0 } });
  await b.rest('POST', '/api/identity', { name: 'bob' });
  await b.rest('POST', '/api/announce', {});
  const imported = await a.rest('POST', '/api/contacts', { card: (await b.rest('GET', '/api/state')).json.transport.card });
  assert.equal(imported.status, 200);
  assert.deepEqual(imported.json, { fp: b.fp, name: 'bob', shown: true });
});

// Invariant: Delete, Revoke and Leave are REST routes behind the request guard, answering {id} or the engine's codes
// with their statuses (403 NOT_OWNER, 404 INBOX_UNKNOWN, 409 NOT_MEMBER and OWNER_CANNOT_LEAVE, 400 BAD_REQUEST).
test('POST api/inboxes/:id/delete and /leave answer their codes', async () => {
  const { installs } = await makeNetwork(['alice', 'bob', 'carol']);
  const [a, b, c] = installs;
  const { id: team } = await a.engine.createSharedInbox('team');
  await syncAll(installs);
  await b.engine.requestJoin(team);
  await syncAll(installs);
  await a.engine.respondJoin(a.engine.state().joinRequests.incoming[0].id, true);
  await syncAll(installs);
  const { id: inv, inbox: personal } = await a.engine.invite(b.fp);
  await syncAll(installs);
  await b.engine.respondInvite(inv, true);
  await syncAll(installs);
  const post = (x, p, body = {}, headers) => x.rest('POST', p, body, headers);
  const code = (r) => [r.status, r.json?.code];
  assert.deepEqual(code(await post(b, `/api/inboxes/${team}/delete`)), [403, 'NOT_OWNER']);
  assert.deepEqual(code(await post(a, `/api/inboxes/${'f'.repeat(32)}/delete`)), [404, 'INBOX_UNKNOWN']);
  assert.deepEqual(code(await post(c, `/api/inboxes/${personal}/delete`)), [404, 'INBOX_UNKNOWN'], 'carol never saw the personal inbox');
  assert.deepEqual(code(await post(a, `/api/inboxes/${team}/leave`)), [409, 'OWNER_CANNOT_LEAVE']);
  assert.deepEqual(code(await post(c, `/api/inboxes/${team}/leave`)), [409, 'NOT_MEMBER']);
  assert.deepEqual(code(await post(a, `/api/inboxes/${personal}/leave`)), [400, 'BAD_REQUEST']);
  assert.equal((await post(b, `/api/inboxes/${team}/leave`, {}, { 'content-type': 'text/plain', 'sec-fetch-site': 'same-origin' })).status, 415);
  assert.equal((await post(b, `/api/inboxes/${team}/leave`, {}, { ...PAGE_HEADERS, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post(a, `/api/inboxes/${team}/delete`, {}, { ...PAGE_HEADERS, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.ok(b.engine.listInboxes().some((x) => x.id === team), 'a refused request changed nothing');
  const left = await post(b, `/api/inboxes/${team}/leave`);
  assert.equal(left.status, 200);
  assert.match(left.json.id, /^[0-9a-f]{32}$/);
  const revoked = await post(b, `/api/inboxes/${personal}/delete`);
  assert.equal(revoked.status, 200);
  assert.match(revoked.json.id, /^[0-9a-f]{32}$/);
  const deleted = await post(a, `/api/inboxes/${team}/delete`);
  assert.equal(deleted.status, 200);
  assert.match(deleted.json.id, /^[0-9a-f]{32}$/);
  assert.ok(!a.engine.listInboxes().some((x) => x.id === team));
  for (const x of installs) await x.close();
});

// ---- file upload and download ----

const fileSha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const UPLOAD_HEADERS = { 'content-type': 'application/octet-stream', 'sec-fetch-site': 'same-origin' };

// Streams `chunks` (Buffers) as a POST; resolves {status, json, closed} as soon as an answer arrives (whatever is left
// is not sent) or {error} when the connection drops first. `length` sets Content-Length; without it the body is
// chunked.
function upload(port, p, chunks, { headers = UPLOAD_HEADERS, length } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, headers: { ...headers, ...(length === undefined ? {} : { 'content-length': length }) } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode, headers: res.headers, json, closed: res.headers.connection === 'close' });
      });
    });
    req.on('error', (err) => resolve({ error: err.code }));
    let i = 0;
    let answered = false;
    req.on('response', () => { answered = true; });
    const pump = () => {
      while (!answered && i < chunks.length) if (!req.write(chunks[i++])) return req.once('drain', pump);
      if (!answered) req.end();
    };
    pump();
  });
}

async function filePair(opts = {}) {
  const shareDir = tmpDir('code-inbox-share-');
  const a = await makeInstall(shareDir, { name: 'alice', ...opts });
  const b = await makeInstall(shareDir, { name: 'bob' });
  await syncAll([a, b]);
  const { id, inbox } = await a.engine.invite(b.fp);
  await syncAll([a, b]);
  await b.engine.respondInvite(id, true);
  await syncAll([a, b]);
  await a.rest('GET', '/api/health');
  return { a, b, inbox, port: a.server.address().port, close: async () => { await a.close(); await b.close(); } };
}
const uploadDir = (x) => fs.readdirSync(path.join(x.dataDir, 'files', 'upload'));

// Invariant: the page uploads raw bytes with the name in the query; the answer is the file message, and the messages
// route lists the file as held.
test('POST api/inboxes/:id/files sends a file message; the row shows it held', async () => {
  const { a, inbox, port, close } = await filePair();
  const buf = Buffer.from('hello file\n'.repeat(1000));
  const r = await upload(port, `/api/inboxes/${inbox}/files?name=${encodeURIComponent('Q3 report+final.txt')}`, [buf.subarray(0, 5000), buf.subarray(5000)], { length: buf.length });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { id: r.json.id, inbox, file: { name: 'Q3 report+final.txt', size: buf.length, sha256: fileSha(buf) } });
  await a.engine.settleFiles();
  await a.engine.sync(); // the share copy is published
  const rows = (await a.rest('GET', `/api/inboxes/${inbox}/messages`)).json.messages;
  assert.deepEqual(rows.map((m) => [m.id, m.body, m.file]), [[r.json.id, '', { name: 'Q3 report+final.txt', size: buf.length, sha256: fileSha(buf), state: 'held', have: buf.length, error: null, publish: null }]]);
  await close();
});

// Invariant: an upload passes the same guards as every mutating route (403 cross-site), takes only
// application/octet-stream (415), refuses a declared size over the cap before reading (413) and a name outside the
// rule (400): none of them leaves an upload tmp or a message.
test('an upload is refused 403 cross-site, 415 by type, 413 by Content-Length, 400 by name', async () => {
  const { a, inbox, port, close } = await filePair({ fileMaxBytes: 1000 });
  const p = `/api/inboxes/${inbox}/files?name=x.bin`;
  const one = [Buffer.alloc(10)];
  assert.equal((await upload(port, p, one, { headers: { ...UPLOAD_HEADERS, 'sec-fetch-site': 'cross-site' }, length: 10 })).json.code, 'FORBIDDEN');
  assert.equal((await upload(port, p, one, { headers: { ...UPLOAD_HEADERS, 'content-type': 'application/json' }, length: 10 })).status, 415);
  const big = await upload(port, p, [Buffer.alloc(1001)], { length: 1001 });
  assert.equal(big.status, 413);
  assert.equal(big.json.code, 'FILE_TOO_LARGE');
  assert.equal((await upload(port, `/api/inboxes/${inbox}/files`, one, { length: 10 })).json.code, 'FILE_NAME_INVALID');
  assert.equal((await upload(port, `/api/inboxes/${inbox}/files?name=a%2Fb`, one, { length: 10 })).status, 400);
  assert.equal((await upload(port, `/api/inboxes/${'f'.repeat(32)}/files?name=x`, one, { length: 10 })).json.code, 'INBOX_UNKNOWN');
  assert.deepEqual(uploadDir(a), []);
  assert.deepEqual(a.engine.messages(inbox), []);
  await close();
});

// Invariant: a body that streams past the cap (no or a false Content-Length) is refused 413 FILE_TOO_LARGE, the
// connection is closed, and the partial upload is removed.
test('an upload streamed past the cap is refused 413, the connection closes and its tmp is gone', async () => {
  const { a, inbox, port, close } = await filePair({ fileMaxBytes: 64 * 1024 });
  const chunks = Array.from({ length: 64 }, () => Buffer.alloc(16 * 1024, 7));
  const r = await upload(port, `/api/inboxes/${inbox}/files?name=big.bin`, chunks);
  assert.equal(r.status, 413);
  assert.equal(r.json.code, 'FILE_TOO_LARGE');
  assert.equal(r.closed, true);
  await waitUntil(() => uploadDir(a).length === 0);
  assert.deepEqual(a.engine.messages(inbox), []);
  await close();
});

// Invariant: a held file downloads with its exact bytes, its size, and an attachment disposition carrying the exact
// name (RFC 5987) beside an ASCII fallback; a message without a file, an unknown message and a file not held are
// refused with their codes.
test('GET .../messages/:msg/file downloads a held file; refusals answer their codes', async () => {
  const { a, b, inbox, port, close } = await filePair();
  const buf = crypto.randomBytes(200_000);
  const name = 'naïve "quote" 文件.bin';
  const sent = await upload(port, `/api/inboxes/${inbox}/files?name=${encodeURIComponent(name)}`, [buf], { length: buf.length });
  const got = await new Promise((resolve) => http.get({ host: '127.0.0.1', port, path: `/api/inboxes/${inbox}/messages/${sent.json.id}/file` }, (res) => {
    const parts = [];
    res.on('data', (c) => parts.push(c));
    res.on('end', () => resolve({ res, body: Buffer.concat(parts) }));
  }));
  assert.equal(got.res.statusCode, 200);
  assert.ok(got.body.equals(buf));
  assert.equal(got.res.headers['content-length'], String(buf.length));
  assert.equal(got.res.headers['content-type'], 'application/octet-stream');
  hasSecurityHeaders({ status: 200, headers: got.res.headers });
  const cd = got.res.headers['content-disposition'];
  assert.match(cd, /^attachment; filename="[\x20-\x7e]*"; filename\*=UTF-8''[A-Za-z0-9%!._~-]+$/);
  assert.equal(decodeURIComponent(cd.split("''")[1]), name);
  assert.ok(!/"[^"]*"[^;]*"/.test(cd.split(';')[1]), 'the fallback has no inner quote');
  const text = await a.engine.sendMessage(inbox, 'plain');
  const at = (msg, ib = inbox) => a.rest('GET', `/api/inboxes/${ib}/messages/${msg}/file`);
  assert.deepEqual([(await at(text.id)).status, (await at(text.id)).json.code], [409, 'FILE_NONE']);
  assert.deepEqual([(await at('0'.repeat(32))).status, (await at('0'.repeat(32))).json.code], [404, 'MESSAGE_UNKNOWN']);
  assert.equal((await at(sent.json.id, 'f'.repeat(32))).json.code, 'INBOX_UNKNOWN');
  // The receiver lists the file but does not hold its bytes.
  await syncAll([a, b]);
  const r = await b.rest('GET', `/api/inboxes/${inbox}/messages/${sent.json.id}/file`);
  assert.deepEqual([r.status, r.json.code], [404, 'FILE_NOT_HELD']);
  assert.equal((await b.rest('GET', `/api/inboxes/${inbox}/messages`)).json.messages.find((m) => m.id === sent.json.id).file.state, 'none');
  await close();
});

async function waitUntil(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Invariant: the page requests a file (POST …/file/fetch), sees its row reach held, downloads it, and deletes it
// (POST …/file/delete) back to none; both routes refuse what the engine refuses, and cross-site requests.
test('POST …/file/fetch and …/file/delete drive a receiver\'s copy; refusals answer their codes', async () => {
  const { a, b, inbox, port, close } = await filePair();
  const buf = crypto.randomBytes(40_000);
  const sent = await upload(port, `/api/inboxes/${inbox}/files?name=x.bin`, [buf], { length: buf.length });
  await a.engine.settleFiles();
  await syncAll([a, b]);
  const base = `/api/inboxes/${inbox}/messages/${sent.json.id}/file`;
  const first = await b.rest('POST', `${base}/fetch`, {});
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.json).sort(), ['error', 'have', 'state']);
  await b.engine.settleFiles();
  const row = () => b.rest('GET', `/api/inboxes/${inbox}/messages`).then((r) => r.json.messages.find((m) => m.id === sent.json.id).file);
  assert.deepEqual(await row(), { name: 'x.bin', size: buf.length, sha256: fileSha(buf), state: 'held', have: buf.length, error: null, publish: null });
  const dl = await b.rest('GET', base);
  assert.equal(dl.status, 200);
  const del = await b.rest('POST', `${base}/delete`, {});
  assert.deepEqual([del.status, del.json], [200, { state: 'none' }]);
  assert.equal((await row()).state, 'none');
  assert.deepEqual([(await b.rest('GET', base)).status], [404]);
  const text = await a.engine.sendMessage(inbox, 'no file');
  await syncAll([a, b]);
  for (const action of ['fetch', 'delete']) {
    const code = async (p) => { const r = await b.rest('POST', p, {}); return [r.status, r.json.code]; };
    assert.deepEqual(await code(`/api/inboxes/${inbox}/messages/${text.id}/file/${action}`), [409, 'FILE_NONE']);
    assert.deepEqual(await code(`/api/inboxes/${inbox}/messages/${'0'.repeat(32)}/file/${action}`), [404, 'MESSAGE_UNKNOWN']);
    assert.deepEqual(await code(`/api/inboxes/${'f'.repeat(32)}/messages/${sent.json.id}/file/${action}`), [404, 'INBOX_UNKNOWN']);
    assert.equal((await b.rest('POST', `${base}/${action}`, {}, { ...PAGE_HEADERS, 'sec-fetch-site': 'cross-site' })).status, 403);
  }
  await close();
});

// Invariant (no hung upload): an upload whose body stops arriving, while its connection stays open, is ended after
// uploadStallMs of silence: the request is closed and its partial upload removed, so nothing waits forever (cc's
// proxy keeps the connection open after the browser cancels).
test('an upload that goes silent mid-body is ended and leaves no tmp file', async () => {
  const logged = captureLog();
  const { a, inbox, port, close } = await filePair({ uploadStallMs: 200, log: logged });
  const sock = net.connect(port, '127.0.0.1');
  await once(sock, 'connect');
  sock.on('error', () => {});
  sock.write(`POST /api/inboxes/${inbox}/files?name=x.bin HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 100000\r\n\r\n`);
  sock.write(Buffer.alloc(1000, 1));
  await waitUntil(() => uploadDir(a).length === 1);
  await Promise.race([once(sock, 'close'), new Promise((_, no) => setTimeout(() => no(new Error('the stalled upload was never ended')), 5000))]);
  await waitUntil(() => uploadDir(a).length === 0);
  assert.deepEqual(a.engine.messages(inbox), []);
  assert.deepEqual(logged.lines.filter((l) => l.includes('request failed')), [], 'a stall is expected, not a failure to log');
  await close();
});

// Invariant (the stall limit watches only the body): once the whole body has arrived, however long the handler then
// takes (a store write, delivery, the engine lock) the request is answered normally, never cut off as a stall.
test('a fully received upload whose handler outlasts the stall limit still gets its answer', async (t) => {
  const route = {
    method: 'POST', path: /^\/api\/slow$/, mutating: true, raw: { maxBytes: 1000 },
    handler: async ({ stream }) => {
      let n = 0;
      for await (const c of stream.iterator({ destroyOnReturn: false })) n += c.length;
      await new Promise((r) => setTimeout(r, 400));
      return { got: n };
    },
  };
  const server = createServer({ routes: [route], distDir: tmpDir(), statusFor: () => 500, uploadStallMs: 100, log: captureLog() });
  const port = await listen(server);
  t.after(() => server.close());
  const r = await upload(port, '/api/slow', [Buffer.alloc(10, 1)], { length: 10 });
  assert.deepEqual([r.error, r.status, r.json], [undefined, 200, { got: 10 }]);
});

// Invariant: the stall limit is on silence, not on the upload's total time: a slow upload that keeps sending lasts
// well past uploadStallMs and still lands.
test('a slow upload that keeps sending is not cut off', async () => {
  const { a, inbox, port, close } = await filePair({ uploadStallMs: 300 });
  const parts = Array.from({ length: 8 }, (_, i) => Buffer.alloc(500, i));
  const done = new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: `/api/inboxes/${inbox}/files?name=slow.bin`, headers: { ...UPLOAD_HEADERS, 'content-length': 4000 } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    });
    let i = 0;
    const next = () => { req.write(parts[i++]); if (i < parts.length) setTimeout(next, 100); else req.end(); };
    next();
  });
  const r = await done;
  assert.equal(r.status, 200);
  assert.equal(r.json.file.size, 4000);
  assert.deepEqual(a.engine.messages(inbox).map((m) => m.file.size), [4000]);
  await close();
});
