import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NOTIFY_DEBOUNCE_MS, NOTIFY_RETRY_MS, NOTIFY_SPAWN_GRACE_MS, activationText } from '../src/notifier.js';
import { loadIdentity } from '../src/identity.js';
import { encodeRecord } from '../src/records.js';
import { SHARE_ROOT } from '../src/transport/fileShare.js';
import { withLock } from '../src/mutex.js';
import { connectPersonal, fakeCc, fakeClock, makeInstall, syncAll, tmpDir } from './helpers.mjs';

// alice's install notifies operators' conductors (via fakeCc, on a fake clock); bob sends her mail. P is the
// personal inbox alice-bob, T a shared inbox alice owns with bob a member.
const SENTINEL = 'SENTINEL-BODY-7f3a do not leak me';
const START = 'You are the inbox operator. Triage mail.';

// Makes obj[name]() run once, whoever calls it first.
function once(obj, name) {
  const original = obj[name].bind(obj);
  let result;
  let called = false;
  obj[name] = () => { if (!called) { called = true; result = original(); } return result; };
}

// Runs a test body against a fresh setup and always tears it down: a failing assertion fails the test instead of
// leaving servers open, which would hang the runner.
async function scoped(fn) {
  const s = await setup();
  try { await fn(s); } finally { await s.close(); }
}

async function setup() {
  const cc = await fakeCc({ instances: [] });
  const clock = fakeClock();
  const shareDir = tmpDir('code-inbox-share-');
  const a = await makeInstall(shareDir, { name: 'alice', env: cc.env, schedule: clock.schedule, now: clock.now });
  const b = await makeInstall(shareDir, { name: 'bob' });
  await syncAll([a, b]);
  const P = await connectPersonal(a, b);
  const { id: T } = await a.engine.createSharedInbox('team');
  await syncAll([a, b]);
  const inv = await a.engine.inviteMember(T, b.fp);
  await syncAll([a, b]);
  await b.engine.respondInvite(inv.id, true);
  await syncAll([a, b]);
  // Fires due timers, then waits for the flushes they started.
  const tick = async (ms = NOTIFY_DEBOUNCE_MS) => { clock.advance(ms); await a.notifier.settled(); };
  const fromBob = async (inbox = P, n = 1) => {
    for (let i = 0; i < n; i += 1) await b.engine.sendMessage(inbox, `${SENTINEL} #${i}`);
    await a.engine.sync();
  };
  const operator = async (name = 'alpha', startPrompt = START) => (await a.notifier.createOperator({ name, startPrompt })).operator;
  // Hits to the routes the delivery sequence uses, in order.
  const sequence = () => cc.state.hits.filter((h) => !h.startsWith('GET '));
  // Bounded: a regression fails the test instead of hanging it.
  const waitFor = async (fn, what = 'condition') => {
    const deadline = Date.now() + 3000;
    while (!fn()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setImmediate(r));
    }
  };
  for (const [obj, name] of [[a, 'close'], [b, 'close'], [cc, 'close']]) once(obj, name); // a test may close an install itself
  return { cc, clock, shareDir, a, b, P, T, tick, fromBob, operator, sequence, waitFor, close: async () => { await a.close(); await b.close(); cc.close(); } };
}

const savedNotify = (s) => JSON.parse(fs.readFileSync(path.join(s.a.dataDir, 'notify.json'), 'utf8'));
const refuse = (code = 'SESSION_NOT_LIVE') => ({ status: 200, body: { ok: false, code, reason: 'refused' } });
const failure = (message = 'boom') => ({ status: 500, body: { error: message } });

// Invariant: mail routed to None is never notified, and routing it later does not announce what already arrived (a
// None inbox advances its watermark as mail is accepted); mail that arrives after routing is notified.
test('unrouted mail is not notified, and a default set later does not announce it', () => scoped(async (s) => {
  await s.fromBob(s.P, 2);
  await s.tick();
  assert.deepEqual(s.cc.state.prompts, []);
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  await s.tick();
  await s.tick(NOTIFY_RETRY_MS);
  assert.deepEqual(s.cc.state.prompts, []);
  assert.deepEqual(s.cc.state.spawns, []);
  await s.fromBob(s.P, 1);
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 1);
}));

// Invariant: with no remembered conductor the delivery is exactly spawn → title → one prompt, in that order; the
// spawn body is a normal conductor, the title is the operator's name, the prompt is its start prompt then the
// counts and no body, and the session is remembered.
test('a default operator without a conductor spawns, titles, then sends one first prompt', () => scoped(async (s) => {
  const op = await s.operator('alpha');
  await s.a.notifier.setDefaultOperator(op.id);
  await s.fromBob(s.P, 2);
  await s.tick();
  assert.deepEqual(s.sequence(), ['POST /api/instances', 'PUT /api/sessions/N1/title', 'POST /mcp/tools/send_prompt']);
  assert.deepEqual(s.cc.state.spawns, [{ project: '.conduct', role: 'conductor', mode: 'bypassPermissions' }]);
  assert.deepEqual(s.cc.state.titles, [{ sessionId: 'N1', title: 'alpha' }]);
  assert.equal(s.cc.state.prompts.length, 1);
  const [{ sessionId, text, plugin }] = s.cc.state.prompts;
  assert.equal(sessionId, 'N1');
  assert.equal(plugin, 'code-inbox', 'cc records the mail prompt as the plugin\'s, not the user\'s');
  assert.ok(text.startsWith(`${START}\n\n[code-inbox] New mail: `), text);
  assert.match(text, /2 from bob \[[0-9a-f]{16}\]/);
  assert.equal(text.includes('SENTINEL'), false, 'no body in the prompt');
  assert.equal(s.a.notifier.view().operators[0].sessionId, 'N1');
  assert.equal(s.a.notifier.view().operators[0].owed, 0);
}));

// Invariant: a live remembered conductor gets the prompt whatever it is doing (a send into a busy one steers its
// turn), with no spawn, no title and no start prompt.
test('a busy live conductor is prompted without spawning or titling', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  await s.fromBob();
  await s.tick();
  s.cc.state.instances.find((r) => r.sessionId === 'N1').status = 'turn';
  await s.fromBob();
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 2);
  assert.equal(s.cc.state.prompts[1].sessionId, 'N1');
  assert.equal(s.cc.state.prompts[1].text.startsWith('[code-inbox]'), true);
  assert.equal(s.cc.state.spawns.length, 1);
  assert.equal(s.cc.state.titles.length, 1);
}));

// Invariant: a remembered conductor that is exited, crashed or unlisted is waited for inside NOTIFY_SPAWN_GRACE_MS
// (cc may still be restoring it) and replaced by exactly one new conductor after it.
for (const [label, kill] of [
  ['exited', (s) => { s.cc.state.instances.find((r) => r.sessionId === 'N1').status = 'exited'; }],
  ['crashed', (s) => { s.cc.state.instances.find((r) => r.sessionId === 'N1').status = 'crashed'; }],
  ['unlisted', (s) => { s.cc.state.instances = []; }],
]) {
  test(`a ${label} remembered conductor is waited for, then replaced once`, () => scoped(async (s) => {
    const op = await s.operator();
    await s.a.notifier.setDefaultOperator(op.id);
    await s.fromBob();
    await s.tick();
    assert.equal(s.cc.state.spawns.length, 1);
    kill(s);
    await s.fromBob();
    await s.tick();
    assert.equal(s.cc.state.spawns.length, 1, 'inside the grace: no replacement');
    assert.match(s.a.notifier.view().operators[0].lastError.reason, /not live/);
    await s.tick(NOTIFY_SPAWN_GRACE_MS);
    assert.equal(s.cc.state.spawns.length, 2);
    assert.equal(s.cc.state.prompts.length, 2);
    assert.equal(s.cc.state.prompts[1].sessionId, 'N2');
    assert.equal(s.cc.state.prompts[1].text.startsWith(START), true, 'the replacement is a first prompt');
    assert.equal(s.a.notifier.view().operators[0].sessionId, 'N2');
  }));
}

// Invariant: the remembered conductor and the watermarks persist: a restart reuses the conductor, never repeats
// delivered mail, and delivers mail that was owed when the backend stopped.
test('a restart reuses the remembered conductor and neither repeats nor loses mail', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  await s.fromBob();
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 1);
  await s.fromBob(); // owed when the backend stops
  await s.a.close();
  const clock = fakeClock();
  const again = await makeInstall(null, { dataDir: s.a.dataDir, env: s.cc.env, schedule: clock.schedule, now: clock.now });
  try {
    assert.equal(again.notifier.view().operators[0].sessionId, 'N1');
    clock.advance(NOTIFY_DEBOUNCE_MS);
    await again.notifier.settled();
    assert.equal(s.cc.state.prompts.length, 2, 'the owed mail is delivered once');
    assert.match(s.cc.state.prompts[1].text, /1 from bob/);
    assert.equal(s.cc.state.prompts[1].sessionId, 'N1');
    assert.equal(s.cc.state.spawns.length, 1, 'no second conductor');
    clock.advance(NOTIFY_RETRY_MS);
    await again.notifier.settled();
    assert.equal(s.cc.state.prompts.length, 2, 'nothing repeated');
  } finally {
    await again.close();
  }
}));

// Invariant: a refused spawn spawns once per attempt, names itself in lastError, and the retry that succeeds
// delivers exactly one prompt (a burst never starts two conductors).
test('a refused spawn is retried; one conductor and one prompt result', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  s.cc.state.spawn = () => failure('no capacity');
  await s.fromBob(s.P, 3);
  await s.tick();
  assert.equal(s.cc.state.spawns.length, 1);
  assert.match(s.a.notifier.view().operators[0].lastError.reason, /spawn failed.*no capacity/);
  s.cc.state.spawn = null;
  await s.tick(NOTIFY_RETRY_MS);
  assert.equal(s.cc.state.spawns.length, 2);
  assert.equal(s.cc.state.prompts.length, 1);
  assert.equal(s.a.notifier.view().operators[0].lastError, null);
}));

// Invariant: a spawned conductor is remembered before anything else, so a refused title is retried on the SAME
// session (no leaked conductor) and then the start prompt and text go out together.
test('a refused title is retried on the same conductor', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  s.cc.state.setTitle = () => failure('title down');
  await s.fromBob();
  await s.tick();
  assert.equal(s.cc.state.spawns.length, 1);
  assert.deepEqual(s.cc.state.prompts, []);
  assert.match(s.a.notifier.view().operators[0].lastError.reason, /title/);
  assert.equal(s.a.notifier.view().operators[0].step, 'title');
  s.cc.state.setTitle = null;
  await s.tick(NOTIFY_RETRY_MS);
  assert.equal(s.cc.state.spawns.length, 1);
  assert.equal(s.cc.state.titles.length, 2);
  assert.equal(s.cc.state.titles[1].sessionId, 'N1');
  assert.equal(s.cc.state.prompts.length, 1);
  assert.equal(s.cc.state.prompts[0].text.startsWith(`${START}\n\n`), true);
}));

// Invariant: a refused first prompt is re-sent, start prompt included, to the same conductor (the `step` resumes);
// later prompts carry no start prompt.
test('a refused first prompt is re-sent with the start prompt to the same conductor', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  s.cc.state.sendPrompt = () => refuse();
  await s.fromBob();
  await s.tick();
  assert.match(s.a.notifier.view().operators[0].lastError.reason, /SESSION_NOT_LIVE/);
  assert.equal(s.a.notifier.view().operators[0].step, 'prompt');
  s.cc.state.sendPrompt = null;
  await s.tick(NOTIFY_RETRY_MS);
  assert.equal(s.cc.state.spawns.length, 1);
  assert.equal(s.cc.state.titles.length, 1);
  assert.equal(s.cc.state.prompts.length, 2);
  assert.deepEqual(s.cc.state.prompts.map((p) => p.sessionId), ['N1', 'N1']);
  assert.equal(s.cc.state.prompts[1].text.startsWith(START), true);
  assert.equal(s.a.notifier.view().operators[0].step, null);
  await s.fromBob();
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 3);
  assert.equal(s.cc.state.prompts[2].text.startsWith('[code-inbox]'), true);
}));

// Invariant: one operator's mail from several inboxes is coalesced into one prompt naming each inbox.
test('a burst across two inboxes of one operator is one prompt', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  await s.fromBob(s.P, 2);
  await s.fromBob(s.T, 1);
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 1);
  const { text } = s.cc.state.prompts[0];
  assert.ok(text.includes(`(${s.P.slice(0, 8)})`) && text.includes(`(${s.T.slice(0, 8)})`), text);
  assert.match(text, /inbox team/);
}));

// Invariant: operators do not wait on each other: one that keeps failing never delays another's delivery, and
// each keeps its own lastError.
test('a failing operator does not delay another operator', () => scoped(async (s) => {
  const alpha = await s.operator('alpha');
  const beta = await s.operator('beta');
  await s.a.notifier.assignInbox(s.P, alpha.id);
  await s.a.notifier.assignInbox(s.T, beta.id);
  s.cc.state.setTitle = ({ title }) => (title === 'alpha' ? failure('alpha title down') : null);
  await s.fromBob(s.P);
  await s.fromBob(s.T);
  await s.tick();
  const view = () => Object.fromEntries(s.a.notifier.view().operators.map((o) => [o.name, o]));
  assert.match(view().alpha.lastError.reason, /alpha title down/);
  assert.equal(view().beta.lastError, null);
  assert.equal(s.cc.state.prompts.length, 1);
  await s.fromBob(s.T);
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 2, 'beta delivers again while alpha is still failing');
  const betaSession = s.cc.state.titles.find((t) => t.title === 'beta').sessionId;
  assert.equal(s.cc.state.prompts.every((p) => p.sessionId === betaSession), true);
}));

// Invariant: watermarks follow the inbox, not the operator: reassigning an inbox moves its undelivered mail to the
// new operator and never repeats what the old one delivered.
test('reassigning an inbox hands its undelivered mail over and does not repeat delivered mail', () => scoped(async (s) => {
  const alpha = await s.operator('alpha');
  const beta = await s.operator('beta');
  await s.a.notifier.setDefaultOperator(alpha.id);
  await s.fromBob(); // delivered by alpha
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 1);
  s.cc.state.sendPrompt = ({ sessionId }) => (sessionId === 'N1' ? refuse() : null);
  await s.fromBob(s.P, 2); // alpha's delivery of these fails
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 2);
  await s.a.notifier.assignInbox(s.P, beta.id);
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 3);
  assert.equal(s.cc.state.prompts[2].sessionId, 'N2');
  assert.match(s.cc.state.prompts[2].text, /: 2 from bob/);
  await s.tick(NOTIFY_RETRY_MS);
  assert.equal(s.cc.state.prompts.length, 3, 'alpha no longer announces P');
}));

// Invariant: a message inside a prompt in flight is reserved to it: reassigning its inbox mid-send never puts it in
// a second prompt.
test('a message in flight is announced once even when its inbox is reassigned', () => scoped(async (s) => {
  const alpha = await s.operator('alpha');
  const beta = await s.operator('beta');
  await s.a.notifier.setDefaultOperator(alpha.id);
  await s.fromBob();
  await s.tick(); // alpha gets a conductor
  assert.equal(s.cc.state.prompts.length, 1);
  let release;
  s.cc.state.sendPrompt = () => new Promise((r) => { release = () => r({ status: 200, body: { sessionId: 'N1', status: 'turn' } }); });
  await s.fromBob();
  s.clock.advance(NOTIFY_DEBOUNCE_MS);
  await s.waitFor(() => release);
  await s.a.notifier.assignInbox(s.P, beta.id);
  s.cc.state.sendPrompt = null;
  s.clock.advance(NOTIFY_DEBOUNCE_MS); // beta's debounce, if it had anything owed: its flush would not wait on the network
  assert.equal(s.cc.state.prompts.length, 2, "beta's flush excludes the message in flight");
  assert.equal(s.cc.state.spawns.length, 1, 'beta starts no conductor for it');
  release();
  await s.a.notifier.settled();
  await s.tick(NOTIFY_RETRY_MS);
  assert.equal(s.cc.state.prompts.length, 2);
  assert.equal(s.cc.state.prompts.every((p) => p.sessionId === 'N1'), true);
}));

// Invariant: clearing the default drops the mail it owed: it is never announced, even when a default is set again.
test('mail owed when the default is cleared is never announced', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  await s.fromBob(s.P, 2); // owed, not yet delivered
  await s.a.notifier.setDefaultOperator(null);
  await s.a.notifier.setDefaultOperator(op.id);
  await s.tick();
  await s.tick(NOTIFY_RETRY_MS);
  assert.deepEqual(s.cc.state.prompts, []);
  await s.fromBob();
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 1);
  assert.match(s.cc.state.prompts[0].text, /: 1 from bob/);
}));

// Invariant: this install's own messages never notify it.
test('own messages do not notify', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  await s.a.engine.sendMessage(s.P, 'from alice herself');
  await s.tick();
  assert.deepEqual(s.cc.state.prompts, []);
}));

// Invariant: "new" is decided by local acceptance seq, never the sender's clock: a backdated message is still
// unread and still notified.
test('a backdated message from a peer is still unread and still notified', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  await s.fromBob();
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 1);
  const bob = await loadIdentity(s.b.dataDir);
  const { bytes } = encodeRecord(bob, { type: 'msg', signer: s.b.fp, ts: 1, inbox: s.P, body: 'from 1970' });
  const dir = path.join(s.shareDir, SHARE_ROOT, 'inboxes', s.P, s.b.fp);
  fs.writeFileSync(path.join(dir, `${'0'.repeat(13)}-${'b'.repeat(32)}.rec`), bytes);
  await s.a.engine.sync();
  await s.tick();
  assert.equal(s.cc.state.prompts.length, 2);
  assert.match(s.cc.state.prompts[1].text, /1 from bob/);
}));

// Invariant: deleting an operator is final: a flush of it still in flight persists nothing for it afterwards.
test('deleting an operator mid-flush leaves nothing of it in notify.json', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  let release;
  s.cc.state.sendPrompt = () => new Promise((r) => { release = () => r({ status: 200, body: { sessionId: 'N1', status: 'turn' } }); });
  await s.fromBob();
  s.clock.advance(NOTIFY_DEBOUNCE_MS);
  await s.waitFor(() => release);
  await s.a.notifier.setDefaultOperator(null);
  await s.a.notifier.deleteOperator(op.id);
  release();
  await s.a.notifier.settled();
  const saved = JSON.parse(fs.readFileSync(path.join(s.a.dataDir, 'notify.json'), 'utf8'));
  assert.deepEqual(saved.operators, {});
  assert.deepEqual(s.a.notifier.view().operators, []);
}));

// Invariant: every message ends up delivered once or still owed: a delivery never advances an inbox's watermark past
// a lower message another prompt still holds, and never repeats a message it already delivered.
test('a held prompt that fails after its inbox was reassigned is still owed, and nothing is announced twice', () => scoped(async (s) => {
  const alpha = await s.operator('alpha');
  const beta = await s.operator('beta');
  await s.a.notifier.setDefaultOperator(alpha.id);
  await s.fromBob();
  await s.tick(); // alpha gets a conductor
  let release;
  s.cc.state.sendPrompt = ({ sessionId }) => (sessionId === 'N1' ? new Promise((r) => { release = r; }) : null);
  await s.fromBob(); // X: held in alpha's prompt
  s.clock.advance(NOTIFY_DEBOUNCE_MS);
  await s.waitFor(() => release, "alpha's held send_prompt");
  await s.a.notifier.assignInbox(s.P, beta.id);
  await s.fromBob(); // Y: newer, delivered by beta while X is held
  s.clock.advance(NOTIFY_DEBOUNCE_MS);
  await s.waitFor(() => s.cc.state.prompts.some((p) => p.sessionId !== 'N1'), "beta's prompt");
  release({ status: 200, body: { ok: false, code: 'SESSION_NOT_LIVE', reason: 'gone' } });
  await s.a.notifier.settled();
  assert.equal(s.a.notifier.view().operators.find((o) => o.name === 'beta').owed, 1, 'the held message is owed again');
  await s.tick();
  const toBeta = s.cc.state.prompts.filter((p) => p.sessionId !== 'N1');
  assert.equal(toBeta.length, 2);
  assert.equal(toBeta.every((p) => /: 1 from bob/.test(p.text)), true);
  await s.tick(NOTIFY_RETRY_MS);
  assert.equal(s.cc.state.prompts.filter((p) => p.sessionId !== 'N1').length, 2, 'nothing announced a third time');
  assert.equal(s.a.notifier.view().operators.every((o) => o.owed === 0), true);
  assert.deepEqual(savedNotify(s).delivered, {}, 'announced seqs above the watermark are pruned once the gap is delivered');
}));

// Invariant: `delivered` stays bounded: across repeated hold, reassign and fail cycles it ends empty each time, and
// every message was announced exactly once.
test('repeated hold, reassign and fail cycles leave no delivered entries behind', () => scoped(async (s) => {
  const alpha = await s.operator('alpha');
  const beta = await s.operator('beta');
  await s.a.notifier.setDefaultOperator(alpha.id);
  await s.fromBob();
  await s.tick(); // alpha: N1
  await s.a.notifier.assignInbox(s.P, beta.id);
  await s.fromBob();
  await s.tick(); // beta: N2
  await s.a.notifier.assignInbox(s.P, alpha.id);
  const sessions = { [alpha.id]: 'N1', [beta.id]: 'N2' };
  let owner = alpha;
  let other = beta;
  for (let i = 0; i < 3; i += 1) {
    let release = null;
    s.cc.state.sendPrompt = ({ sessionId }) => (sessionId === sessions[owner.id] ? new Promise((r) => { release = r; }) : null);
    const before = s.cc.state.prompts.length;
    await s.fromBob(); // X, held by owner
    s.clock.advance(NOTIFY_RETRY_MS); // past any retry a refused cycle left armed
    await s.waitFor(() => release, `cycle ${i}: the held send_prompt`);
    await s.a.notifier.assignInbox(s.P, other.id);
    await s.fromBob(); // Y, delivered by the other operator
    s.clock.advance(NOTIFY_RETRY_MS);
    await s.waitFor(() => s.cc.state.prompts.length === before + 2, `cycle ${i}: the other operator's prompt`);
    release({ status: 200, body: { ok: false, code: 'SESSION_NOT_LIVE', reason: 'gone' } });
    await s.a.notifier.settled();
    s.cc.state.sendPrompt = null;
    await s.tick(NOTIFY_RETRY_MS); // the other operator delivers X
    assert.deepEqual(savedNotify(s).delivered, {}, `cycle ${i}`);
    assert.equal(s.a.notifier.view().operators.every((o) => o.owed === 0), true);
    assert.equal(s.cc.state.prompts.length, before + 3, `cycle ${i}: X once, Y once, plus the refused attempt`);
    [owner, other] = [other, owner];
  }
}));

// Invariant: an announced message above a gap survives a restart as such: after it only the gap is delivered, once,
// and the entry is pruned.
test('a restart with an announced message above an undelivered one delivers only the gap', () => scoped(async (s) => {
  const alpha = await s.operator('alpha');
  const beta = await s.operator('beta');
  await s.a.notifier.setDefaultOperator(alpha.id);
  await s.a.notifier.assignInbox(s.P, beta.id);
  await s.fromBob();
  await s.tick(); // beta: N1
  await s.a.notifier.assignInbox(s.P, alpha.id);
  await s.fromBob();
  await s.tick(); // alpha: N2
  let release = null;
  s.cc.state.sendPrompt = ({ sessionId }) => (sessionId === 'N2' ? new Promise((r) => { release = r; }) : null);
  await s.fromBob(); // X, held by alpha
  s.clock.advance(NOTIFY_DEBOUNCE_MS);
  await s.waitFor(() => release, "alpha's held send_prompt");
  await s.a.notifier.assignInbox(s.P, beta.id);
  await s.fromBob(); // Y, delivered by beta
  s.clock.advance(NOTIFY_DEBOUNCE_MS);
  await s.waitFor(() => s.cc.state.prompts.filter((p) => p.sessionId === 'N1').length === 2, "beta's prompt");
  await s.waitFor(() => savedNotify(s).delivered[s.P]?.length === 1, 'the delivered entry');
  await s.a.close(); // X is still in flight: it is lost with the process and still owed
  release({ status: 200, body: { ok: false, code: 'SESSION_NOT_LIVE', reason: 'gone' } });
  s.cc.state.sendPrompt = null;
  const toBeta = () => s.cc.state.prompts.filter((p) => p.sessionId === 'N1').length;
  const clock = fakeClock();
  const again = await makeInstall(null, { dataDir: s.a.dataDir, env: s.cc.env, schedule: clock.schedule, now: clock.now });
  try {
    clock.advance(NOTIFY_DEBOUNCE_MS);
    await again.notifier.settled();
    assert.equal(toBeta(), 3, 'one prompt for the gap');
    assert.match(s.cc.state.prompts.filter((p) => p.sessionId === 'N1').at(-1).text, /: 1 from bob/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.a.dataDir, 'notify.json'), 'utf8')).delivered, {});
    clock.advance(NOTIFY_RETRY_MS);
    await again.notifier.settled();
    assert.equal(toBeta(), 3);
  } finally {
    await again.close();
  }
}));

// Invariant: None-routed mail only stops being notified: it stays unread in its inbox.
test('mail routed to None stays unread', () => scoped(async (s) => {
  await s.fromBob(s.P, 2);
  await s.tick();
  assert.equal(s.a.engine.listInboxes().find((b) => b.id === s.P).unread, 2);
}));

// Invariant: stop() is final: a flush still in flight when it is called arms no lane afterwards.
test('a flush in flight at stop() re-arms nothing', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  let release;
  s.cc.state.sendPrompt = () => new Promise((r) => { release = r; });
  await s.fromBob();
  s.clock.advance(NOTIFY_DEBOUNCE_MS);
  await s.waitFor(() => release, 'the held send_prompt');
  s.a.notifier.stop();
  release({ status: 200, body: { ok: false, code: 'SESSION_NOT_LIVE', reason: 'gone' } });
  await s.a.notifier.settled();
  assert.equal(s.clock.pending(), 0);
}));

// Invariant: deleting an operator while its conductor is being titled leaves nothing of it and sends no prompt.
test('deleting an operator during the title step persists nothing and sends nothing', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  let release;
  s.cc.state.setTitle = () => new Promise((r) => { release = r; });
  await s.fromBob();
  s.clock.advance(NOTIFY_DEBOUNCE_MS);
  await s.waitFor(() => release, 'the held title');
  await s.a.notifier.setDefaultOperator(null);
  await s.a.notifier.deleteOperator(op.id);
  release({ status: 200, body: { ok: true } });
  await s.a.notifier.settled();
  assert.deepEqual(s.cc.state.prompts, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.a.dataDir, 'notify.json'), 'utf8')).operators, {});
}));

// Invariant: deleting an operator in the middle of its first delivery sequence sends no prompt and persists nothing
// for it. The store lock is held so the delete lands while the flush is still saving its progress.
test('deleting an operator while the post-title save is pending sends nothing', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(null);
  await s.a.notifier.assignInbox(s.P, op.id);
  let openGate;
  s.cc.state.setTitle = async () => {
    await s.a.notifier.assignInbox(s.P, null);
    await new Promise((ready) => { void withLock(`store:${s.a.dataDir}`, () => new Promise((gate) => { openGate = gate; ready(); })); });
    return null;
  };
  await s.fromBob();
  s.clock.advance(NOTIFY_DEBOUNCE_MS);
  await s.waitFor(() => openGate && s.cc.state.titles.length === 1, 'the title request');
  await new Promise((r) => setTimeout(r, 20)); // the flush now waits in its save
  const deleted = s.a.notifier.deleteOperator(op.id);
  await s.waitFor(() => s.a.engine.settings().routing.operators.length === 0, 'the routing without the operator');
  openGate();
  await deleted;
  await s.a.notifier.settled();
  assert.deepEqual(s.cc.state.prompts, []);
  assert.deepEqual(savedNotify(s).operators, {});
}));

// ---- manual activation ----

const rejects = (promise, code) => assert.rejects(promise, (err) => { assert.equal(err.code, code, err.message); return true; });
const deferred = () => { let release; const gate = new Promise((r) => { release = () => r(null); }); return { gate, release }; };

// Invariant: activating an operator with no conductor and no mail owed is spawn → title → one first prompt (start
// prompt + an activation note listing the routed inboxes, no body), and it leaves the watermarks alone: mail that
// arrives afterwards is delivered once, to the same conductor, without the start prompt.
test('activating an operator with no conductor and no mail spawns, titles and sends one first prompt', () => scoped(async (s) => {
  const op = await s.operator('alpha');
  await s.a.notifier.setDefaultOperator(op.id);
  const out = await s.a.notifier.activate(op.id);
  assert.deepEqual(s.sequence(), ['POST /api/instances', 'PUT /api/sessions/N1/title', 'POST /mcp/tools/send_prompt']);
  assert.deepEqual(out, { operatorId: op.id, sessionId: 'N1', spawned: true, prompted: true, count: 0 });
  const [{ text }] = s.cc.state.prompts;
  assert.ok(text.startsWith(`${START}\n\n[code-inbox] Activated`), text);
  assert.equal(s.cc.state.prompts[0].plugin, 'code-inbox');
  assert.ok(text.includes(`(${s.P.slice(0, 8)})`) && text.includes(`(${s.T.slice(0, 8)})`), text);
  assert.match(text, /untrusted/);
  assert.equal(text.includes('SENTINEL'), false);
  assert.equal(s.a.notifier.view().operators[0].sessionId, 'N1');
  assert.equal(s.a.notifier.view().operators[0].lastDelivery, null, 'an activation is not a delivery');
  await s.fromBob();
  await s.tick();
  assert.equal(s.cc.state.spawns.length, 1);
  assert.equal(s.cc.state.prompts.length, 2);
  assert.equal(s.cc.state.prompts[1].text.startsWith('[code-inbox] New mail'), true, 'no second start prompt');
}));

// Invariant: with mail owed, Activate delivers it now through the normal path (start prompt + the usual text), once:
// the cancelled debounce and the retry timer send nothing more.
test('activating with mail owed delivers it immediately, once', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  await s.fromBob(s.P, 2);
  const out = await s.a.notifier.activate(op.id);
  assert.equal(out.count, 2);
  assert.equal(s.cc.state.prompts.length, 1);
  assert.ok(s.cc.state.prompts[0].text.startsWith(`${START}\n\n[code-inbox] New mail: `));
  assert.match(s.cc.state.prompts[0].text, /2 from bob/);
  assert.equal(s.a.notifier.view().operators[0].owed, 0);
  await s.tick();
  await s.tick(NOTIFY_RETRY_MS);
  assert.equal(s.cc.state.prompts.length, 1);
}));

// Invariant: a live, already-primed conductor with nothing owed is left alone: nothing sent, nothing spawned.
test('activating a live conductor with nothing owed sends nothing', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  await s.fromBob();
  await s.tick();
  const out = await s.a.notifier.activate(op.id);
  assert.deepEqual(out, { operatorId: op.id, sessionId: 'N1', spawned: false, prompted: false, count: 0 });
  assert.equal(s.cc.state.spawns.length, 1);
  assert.equal(s.cc.state.prompts.length, 1);
}));

// Invariant: activations of one operator are serialized on its lane: two at once start one conductor.
test('concurrent activations start one conductor', () => scoped(async (s) => {
  const op = await s.operator();
  const results = await Promise.all([s.a.notifier.activate(op.id), s.a.notifier.activate(op.id)]);
  assert.equal(s.cc.state.spawns.length, 1);
  assert.equal(results.filter((r) => r.spawned).length, 1);
  assert.equal(s.cc.state.prompts.length, 1);
}));

// Invariant: an activation never overlaps an automatic flush of the same lane: it waits for it and starts no second
// conductor.
test('activating during an in-flight automatic flush starts no second conductor', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  const { gate, release } = deferred();
  s.cc.state.spawn = () => gate;
  await s.fromBob();
  s.clock.advance(NOTIFY_DEBOUNCE_MS);
  await s.waitFor(() => s.cc.state.spawns.length === 1, 'the automatic spawn');
  const activation = s.a.notifier.activate(op.id);
  release();
  const out = await activation;
  await s.a.notifier.settled();
  assert.equal(s.cc.state.spawns.length, 1);
  assert.equal(out.spawned, false);
  assert.equal(s.cc.state.prompts.length, 1);
}));

// Invariant: inside NOTIFY_SPAWN_GRACE_MS a remembered conductor that is not live is waited for: Activate is refused
// (CONDUCTOR_RESTORING), not allowed to replace it; after the grace it starts one replacement.
test('inside the grace a non-live remembered conductor is refused, not replaced', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.activate(op.id);
  s.cc.state.instances.find((r) => r.sessionId === 'N1').status = 'exited';
  await rejects(s.a.notifier.activate(op.id), 'CONDUCTOR_RESTORING');
  assert.equal(s.cc.state.spawns.length, 1);
  await s.tick(NOTIFY_SPAWN_GRACE_MS);
  const out = await s.a.notifier.activate(op.id);
  assert.equal(s.cc.state.spawns.length, 2);
  assert.equal(out.sessionId, 'N2');
}));

// Invariant: a failed activation with nothing owed is reported to the human and not retried in the background.
test('a refused spawn with nothing owed is reported and not retried', () => scoped(async (s) => {
  const op = await s.operator();
  s.cc.state.spawn = () => failure('no capacity');
  await rejects(s.a.notifier.activate(op.id), 'SPAWN_REFUSED');
  await s.tick(NOTIFY_RETRY_MS);
  assert.equal(s.cc.state.spawns.length, 1);
  assert.equal(s.a.notifier.view().operators[0].lastError, null);
}));

// Invariant: with mail owed, a failed activation is reported AND the lane retries the delivery, once.
test('a refused spawn with mail owed is reported and retried by the lane', () => scoped(async (s) => {
  const op = await s.operator();
  await s.a.notifier.setDefaultOperator(op.id);
  s.cc.state.spawn = () => failure('no capacity');
  await s.fromBob();
  await rejects(s.a.notifier.activate(op.id), 'SPAWN_REFUSED');
  assert.match(s.a.notifier.view().operators[0].lastError.reason, /spawn failed/);
  s.cc.state.spawn = null;
  await s.tick(NOTIFY_RETRY_MS);
  assert.equal(s.cc.state.prompts.length, 1);
  assert.match(s.cc.state.prompts[0].text, /1 from bob/);
}));

// Invariant: a refused title on activation keeps the spawned session; the next Activate resumes on it.
test('a refused title on activation is resumed on the same conductor', () => scoped(async (s) => {
  const op = await s.operator();
  s.cc.state.setTitle = () => failure('title down');
  await rejects(s.a.notifier.activate(op.id), 'TITLE_REFUSED');
  assert.equal(s.a.notifier.view().operators[0].step, 'title');
  s.cc.state.setTitle = null;
  const out = await s.a.notifier.activate(op.id);
  assert.equal(s.cc.state.spawns.length, 1);
  assert.deepEqual([out.sessionId, out.spawned, out.prompted], ['N1', false, true]);
  assert.equal(s.cc.state.prompts[0].text.startsWith(`${START}\n\n`), true);
}));

// Invariant: an unknown operator is refused; an operator no inbox routes to can still be activated, and its note says so.
test('activating an unknown operator is refused; an unrouted one is allowed', () => scoped(async (s) => {
  await rejects(s.a.notifier.activate('nope'), 'OPERATOR_UNKNOWN');
  const op = await s.operator();
  await s.a.notifier.activate(op.id);
  assert.match(s.cc.state.prompts[0].text, /No inbox routes to you yet/);
}));

// Invariant: an operator deleted while its conductor is being spawned is refused as unknown, and no conductor is
// remembered for it (the spawned session is left running).
test('an operator deleted during activation is refused and not remembered', () => scoped(async (s) => {
  const op = await s.operator();
  s.cc.state.spawn = async () => { await s.a.notifier.deleteOperator(op.id); return null; };
  await rejects(s.a.notifier.activate(op.id), 'OPERATOR_UNKNOWN');
  assert.equal(op.id in savedNotify(s).operators, false);
  assert.deepEqual(s.cc.state.prompts, []);
}));

// Invariant: the activation note names only the inboxes given, with unread counts and id8, plus the untrusted notice.
test('activationText lists the given inboxes and the untrusted-content notice', () => {
  const text = activationText([{ id: 'abcdef0123456789', unread: 3 }], { inboxName: () => 'team' });
  assert.match(text, /inbox team \(abcdef01\): 3 unread/);
  assert.match(text, /untrusted/);
  assert.match(activationText([], { inboxName: () => null }), /No inbox routes to you yet/);
});
