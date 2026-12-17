import test from 'node:test';
import assert from 'node:assert/strict';
import { NOTIFY_DEBOUNCE_MS } from '../src/notifier.js';
import { EMPTY_ROUTING, OPERATOR_NAME_MAX, START_PROMPT_MAX, deleteOperator, routeOf } from '../src/operators.js';
import { PAGE_HEADERS, connectPersonal, fakeCc, fakeClock, makeInstall, syncAll, tmpDir } from './helpers.mjs';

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
  const post = async (p, body) => a.rest('POST', p, body);
  const create = async (name = 'alpha', startPrompt = 'start') => (await post('/api/operators', { name, startPrompt })).json;
  const notify = async () => (await a.rest('GET', '/api/state')).json.notify;
  for (const [obj, name] of [[a, 'close'], [b, 'close'], [cc, 'close']]) once(obj, name); // a test may close an install itself
  return { cc, clock, a, b, P, post, create, notify, close: async () => { await a.close(); await b.close(); cc.close(); } };
}

// Invariant: operators created, renamed, edited and deleted over REST show in api/state and survive a restart (the
// routing is persisted in settings).
test('create, rename, edit and delete round-trip through REST and a restart', () => scoped(async (s) => {
  const made = await s.post('/api/operators', { name: '  alpha  ', startPrompt: 'be brief' });
  assert.equal(made.status, 200, made.text);
  const id = made.json.operator.id;
  assert.equal(made.json.operator.name, 'alpha');
  assert.equal(made.json.operator.startPrompt, 'be brief');
  const renamed = await s.post(`/api/operators/${id}/update`, { name: 'beta' });
  assert.equal(renamed.json.operator.startPrompt, 'be brief', 'absent fields are kept');
  await s.post(`/api/operators/${id}/update`, { startPrompt: '' });
  const [op] = (await s.notify()).operators;
  assert.deepEqual([op.id, op.name, op.startPrompt, op.sessionId], [id, 'beta', '', null]);
  await s.a.close();
  const again = await makeInstall(null, { dataDir: s.a.dataDir, env: s.cc.env });
  try {
    assert.deepEqual(again.notifier.view().operators.map((o) => o.name), ['beta']);
    const gone = await again.rest('POST', `/api/operators/${id}/delete`, {});
    assert.equal(gone.status, 200, gone.text);
    assert.deepEqual(gone.json.id, id);
    assert.deepEqual(again.notifier.view().operators, []);
  } finally {
    await again.close();
  }
}));

// Invariant: a refused edit leaves the settings exactly as they were.
test('invalid operators are refused with OPERATOR_INVALID or BAD_REQUEST and change nothing', () => scoped(async (s) => {
  const { operator } = await s.create('alpha');
  const before = JSON.stringify(s.a.engine.settings().routing);
  const cases = [
    [{ name: '   ', startPrompt: '' }, 'OPERATOR_INVALID', 400],
    [{ name: 'x'.repeat(OPERATOR_NAME_MAX + 1), startPrompt: '' }, 'OPERATOR_INVALID', 400],
    [{ name: 'tab\there', startPrompt: '' }, 'OPERATOR_INVALID', 400],
    [{ name: 'ok', startPrompt: 'x'.repeat(START_PROMPT_MAX + 1) }, 'OPERATOR_INVALID', 400],
    [{ name: 7, startPrompt: '' }, 'BAD_REQUEST', 400],
    [{ name: 'ok', startPrompt: 7 }, 'BAD_REQUEST', 400],
    [{ name: 'ok', startPrompt: null }, 'BAD_REQUEST', 400],
    [null, 'BAD_REQUEST', 400],
    ['text', 'BAD_REQUEST', 400],
    [[], 'BAD_REQUEST', 400],
    [{}, 'BAD_REQUEST', 400],
  ];
  for (const [body, code, status] of cases) {
    const r = await s.post('/api/operators', body);
    assert.deepEqual([r.status, r.json.code], [status, code], JSON.stringify(body).slice(0, 80));
    if (!body || typeof body !== 'object' || Object.keys(body).length === 0) continue; // updates: non-objects are checked below; {} changes nothing and is allowed
    const u = await s.post(`/api/operators/${operator.id}/update`, body);
    assert.equal(u.json.code, code, `update ${JSON.stringify(body).slice(0, 40)}`);
  }
  for (const body of [null, 'text', []]) {
    const r = await s.post(`/api/operators/${operator.id}/update`, body);
    assert.deepEqual([r.status, r.json.code], [400, 'BAD_REQUEST'], `update body ${JSON.stringify(body)}`);
  }
  assert.equal(JSON.stringify(s.a.engine.settings().routing), before);
  assert.equal((await s.post('/api/operators', { name: 'x'.repeat(OPERATOR_NAME_MAX), startPrompt: '' })).status, 200, 'the cap itself is allowed');
}));

// Invariant: operator names are unique, so the page's selects never show two identical entries.
test('a taken name is refused on create and on rename: OPERATOR_NAME_TAKEN', () => scoped(async (s) => {
  await s.create('alpha');
  const { operator } = await s.create('beta');
  const dup = await s.post('/api/operators', { name: ' alpha ', startPrompt: '' });
  assert.deepEqual([dup.status, dup.json.code], [409, 'OPERATOR_NAME_TAKEN']);
  const rename = await s.post(`/api/operators/${operator.id}/update`, { name: 'alpha' });
  assert.deepEqual([rename.status, rename.json.code], [409, 'OPERATOR_NAME_TAKEN']);
  assert.equal((await s.post(`/api/operators/${operator.id}/update`, { name: 'beta' })).status, 200, 'keeping its own name is fine');
}));

// Invariant: nothing can point at an operator that does not exist.
test('an unknown operator is refused on update, delete, assign and default: OPERATOR_UNKNOWN', () => scoped(async (s) => {
  const calls = [
    ['/api/operators/nope/update', { name: 'x' }],
    ['/api/operators/nope/delete', {}],
    [`/api/inboxes/${s.P}/operator`, { operatorId: 'nope' }],
    ['/api/default-operator', { operatorId: 'nope' }],
  ];
  for (const [p, body] of calls) {
    const r = await s.post(p, body);
    assert.deepEqual([r.status, r.json.code], [404, 'OPERATOR_UNKNOWN'], p);
  }
  assert.deepEqual(s.cc.state.autostart, []);
}));

// Invariant: an operator that is the default or has a current inbox cannot be deleted (nothing changes); assignments
// of inboxes this install has left never block a delete and are pruned with it.
test('deleting an operator in use is refused: OPERATOR_IN_USE', () => scoped(async (s) => {
  const { operator } = await s.create('alpha');
  await s.post(`/api/inboxes/${s.P}/operator`, { operatorId: operator.id });
  const before = JSON.stringify(s.a.engine.settings().routing);
  const r = await s.post(`/api/operators/${operator.id}/delete`, {});
  assert.deepEqual([r.status, r.json.code], [409, 'OPERATOR_IN_USE']);
  assert.match(r.json.error, /1 inbox/);
  await s.post(`/api/inboxes/${s.P}/operator`, { operatorId: null });
  await s.post('/api/default-operator', { operatorId: operator.id });
  const r2 = await s.post(`/api/operators/${operator.id}/delete`, {});
  assert.equal(r2.json.code, 'OPERATOR_IN_USE');
  assert.match(r2.json.error, /the default/);
  await s.post('/api/default-operator', { operatorId: null });
  assert.notEqual(JSON.stringify(s.a.engine.settings().routing), before);
  assert.equal((await s.post(`/api/operators/${operator.id}/delete`, {})).status, 200);
}));

// Invariant: deleting prunes assignments of inboxes this install no longer belongs to (they cannot block it).
test('deleteOperator ignores and prunes assignments of inboxes that are no longer current', () => {
  const routing = { operators: [{ id: 'o1', name: 'alpha', startPrompt: '' }], assignments: { gone: 'o1', here: 'o1' }, defaultOperator: null };
  assert.throws(() => deleteOperator(routing, 'o1', ['here']), { code: 'OPERATOR_IN_USE' });
  const { routing: next } = deleteOperator(routing, 'o1', []);
  assert.deepEqual(next, { operators: [], assignments: {}, defaultOperator: null });
});

// Invariant: an inbox can only be assigned when this install belongs to it.
test('assigning an inbox this install does not belong to is refused: INBOX_UNKNOWN', () => scoped(async (s) => {
  const { operator } = await s.create();
  const r = await s.post(`/api/inboxes/${'f'.repeat(32)}/operator`, { operatorId: operator.id });
  assert.deepEqual([r.status, r.json.code], [404, 'INBOX_UNKNOWN']);
  assert.equal((await s.post(`/api/inboxes/${s.P}/operator`, { operatorId: 5 })).json.code, 'BAD_REQUEST');
  assert.equal((await s.post('/api/default-operator', { operatorId: 5 })).json.code, 'BAD_REQUEST');
  assert.deepEqual((await s.notify()).assignments, {});
}));

// Invariant: the plugin never touches cc's Auto-start, whatever the routing edit: no call reaches cc's autostart route.
test('creating an operator, assigning an inbox and setting the default never call cc\'s autostart route', () => scoped(async (s) => {
  const { operator, ...rest } = await s.create('alpha');
  assert.deepEqual(Object.keys(rest), []);
  await s.post(`/api/inboxes/${s.P}/operator`, { operatorId: operator.id });
  await s.post('/api/default-operator', { operatorId: operator.id });
  await s.post(`/api/operators/${operator.id}/update`, { name: 'renamed' });
  await s.post(`/api/inboxes/${s.P}/operator`, { operatorId: null });
  await s.post('/api/default-operator', { operatorId: null });
  await s.post(`/api/operators/${operator.id}/delete`, {});
  assert.deepEqual(s.cc.state.autostart, []);
  assert.deepEqual(s.cc.state.hits.filter((h) => h.includes('autostart')), []);
}));

// Invariant: the routing rule: an inbox's own assignment beats the default; unassigned with no default is None.
test('routeOf: assignment beats default; neither is null', () => {
  const routing = { operators: [], assignments: { p: 'a' }, defaultOperator: 'd' };
  assert.equal(routeOf(routing, 'p'), 'a');
  assert.equal(routeOf(routing, 'q'), 'd');
  assert.equal(routeOf({ ...routing, defaultOperator: null }, 'q'), null);
  assert.equal(routeOf(EMPTY_ROUTING, 'q'), null);
});

// Invariant: the old notify surface is gone, and api/sessions answers one row per remembered conductor, joined to
// cc, with liveness decided by `status`.
test('POST api/notify is gone; api/sessions lists remembered conductors with their liveness', () => scoped(async (s) => {
  assert.deepEqual((await s.post('/api/notify', { sessionId: 'x' })).json.code, 'NOT_FOUND');
  const { operator } = await s.create('alpha');
  await s.create('beta');
  await s.post('/api/default-operator', { operatorId: operator.id });
  await s.b.engine.sendMessage(s.P, 'hello');
  await s.a.engine.sync();
  s.clock.advance(NOTIFY_DEBOUNCE_MS);
  await s.a.notifier.settled();
  const row = () => s.cc.state.instances.find((r) => r.sessionId === 'N1');
  row().displayStatus = 'working';
  const sessions = async () => (await s.a.rest('GET', '/api/sessions')).json;
  assert.deepEqual((await sessions()).sessions, [{ operatorId: operator.id, sessionId: 'N1', status: 'idle', displayStatus: 'working', live: true }]);
  row().status = 'exited';
  assert.equal((await sessions()).sessions[0].live, false);
  s.cc.state.instances = [];
  assert.deepEqual((await sessions()).sessions, [{ operatorId: operator.id, sessionId: 'N1', status: null, displayStatus: null, live: false }]);
}));

// Invariant: POST api/operators/:id/activate answers the activation outcome, maps refusals to their statuses, and is
// a mutating route (JSON body only, no cross-site request), so a refused request starts nothing.
test('POST api/operators/:id/activate: outcome, refusals and the mutating guard', () => scoped(async (s) => {
  const { operator } = await s.create('alpha');
  const guarded = (headers) => s.a.rest('POST', `/api/operators/${operator.id}/activate`, {}, headers);
  assert.equal((await guarded({ ...PAGE_HEADERS, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await guarded({ ...PAGE_HEADERS, 'content-type': 'text/plain' })).status, 415);
  assert.deepEqual(s.cc.state.spawns, []);
  const ok = await s.post(`/api/operators/${operator.id}/activate`, {});
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { operatorId: operator.id, sessionId: 'N1', spawned: true, prompted: true, count: 0 });
  const unknown = await s.post('/api/operators/nope/activate', {});
  assert.deepEqual([unknown.status, unknown.json.code], [404, 'OPERATOR_UNKNOWN']);
  const bare = await makeInstall(tmpDir(), { name: 'carol', env: {} });
  const { operator: other } = (await bare.rest('POST', '/api/operators', { name: 'x', startPrompt: 's' })).json;
  const down = await bare.rest('POST', `/api/operators/${other.id}/activate`, {});
  assert.deepEqual([down.status, down.json.code], [503, 'CONDUCTOR_UNAVAILABLE']);
  await bare.close();
}));
