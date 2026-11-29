import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

// The Makefile's contract, driven with real `make` in a scrubbed environment. Skipped where make is absent.

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HAS_MAKE = spawnSync('make', ['--version'], { stdio: 'ignore' }).status === 0;
const MAKE_PATH = spawnSync('sh', ['-c', 'command -v make'], { encoding: 'utf8' }).stdout.trim();
const opts = { skip: !HAS_MAKE && 'make is not on PATH' };
const scrub = (env = {}) => ({ PATH: process.env.PATH, ...env });
const make = (args, env) => spawnSync('make', ['-C', ROOT, ...args], { env: scrub(env), encoding: 'utf8', timeout: 20000 });

const canConnect = (port) => new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port });
  s.once('connect', () => { s.destroy(); resolve(true); });
  s.once('error', () => resolve(false));
});

// Invariant: `make hub` listens on loopback by default, ignores a stray HOST/PORT in the environment, and stops on
// SIGTERM to its process group.
test('make hub defaults to loopback, ignores HOST and PORT, and stops on SIGTERM', opts, async (t) => {
  const child = spawn('make', ['-C', ROOT, 'hub', 'HUB_PORT=0'], {
    env: scrub({ HOST: '0.0.0.0', PORT: '1' }), stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } });
  let err = '';
  child.stderr.on('data', (c) => { err += c; });
  const exited = once(child, 'exit');
  const line = await new Promise((resolve) => {
    let out = '';
    child.stdout.on('data', (c) => { out += c; const m = /^code-inbox hub listening on .*$/m.exec(out); if (m) resolve(m[0]); });
  });
  const m = /^code-inbox hub listening on 127\.0\.0\.1:(\d+)$/.exec(line);
  assert.ok(m, line);
  assert.doesNotMatch(err, /not loopback/);
  assert.equal(await canConnect(Number(m[1])), true);
  process.kill(-child.pid, 'SIGTERM');
  const [code, signal] = await exited;
  // make re-raises the signal on itself; node's own clean exit 0 is pinned by hubCli.test.mjs.
  assert.ok(code === 0 || signal === 'SIGTERM', `exit ${code} ${signal}`);
  assert.equal(await canConnect(Number(m[1])), false);
});

// Invariant: HUB_HOST and HUB_PORT, on the command line or in the environment, become hub.js's --host and --port.
test('HUB_HOST and HUB_PORT map to hub.js flags', opts, () => {
  const expected = /node hub\.js --host '0\.0\.0\.0' --port '9000'/;
  const cli = make(['-n', 'hub', 'HUB_HOST=0.0.0.0', 'HUB_PORT=9000']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, expected);
  const viaEnv = make(['-n', 'hub'], { HUB_HOST: '0.0.0.0', HUB_PORT: '9000' });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  assert.match(viaEnv.stdout, expected);
});

// Invariant: with neither variable set the Makefile passes no flag, so hub.js's own defaults stay the only source.
test('unset variables pass no flags', opts, () => {
  const r = make(['-n', 'hub'], { HOST: 'x', PORT: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /node hub\.js\s*$/m);
  assert.doesNotMatch(r.stdout, /--host|--port/);
});

// Invariant: hub.js's refusal of a bad value reaches the caller as a non-zero exit with its usage.
test('a refused value fails through make', opts, () => {
  const r = make(['hub', 'HUB_PORT=70000']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /usage: node hub\.js/);
});

// Invariant: `make setup` passes on a supported Node, and fails clearly (non-zero, a message) when node is absent.
test('make setup passes here and reports a missing node', opts, () => {
  const ok = make(['setup']);
  assert.equal(ok.status, 0, ok.stderr);
  const missing = spawnSync(MAKE_PATH, ['-C', ROOT, 'setup'], { env: { PATH: '/nonexistent' }, encoding: 'utf8', timeout: 20000 });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /node/i);
});

// Invariant: bare `make` is the help target: it exits 0 and lists the targets without starting a hub.
test('make with no target prints help and exits', opts, () => {
  const r = make([]);
  assert.equal(r.status, 0, r.stderr);
  for (const name of ['setup', 'hub', 'install', 'test', 'HUB_HOST', 'HUB_PORT']) assert.match(r.stdout, new RegExp(name));
  assert.doesNotMatch(r.stdout, /listening on/);
});
