import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The Python hub's Makefile targets, driven with real `make` in a scrubbed environment (never the network: setup-py is
// only dry-run or refused). Skipped where make is absent.

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HAS_MAKE = spawnSync('make', ['--version'], { stdio: 'ignore' }).status === 0;
const opts = { skip: !HAS_MAKE && 'make is not on PATH' };
const scrub = (env = {}) => ({ PATH: process.env.PATH, ...env });
const make = (args, env) => spawnSync('make', ['-C', ROOT, ...args], { env: scrub(env), encoding: 'utf8', timeout: 20000 });

// Invariant: HUB_HOST, HUB_PORT and HUB_PROTO, on the command line or in the environment, become the Python hub's
// --host, --port and --proto, the same mapping `make hub` uses.
test('make hub-py maps HUB_HOST, HUB_PORT and HUB_PROTO to flags', opts, () => {
  const expected = /exec hub-py\/\.venv\/bin\/python -m code_inbox_hub --host '0\.0\.0\.0' --port '9000' --proto 'ws'/;
  const cli = make(['-n', 'hub-py', 'HUB_HOST=0.0.0.0', 'HUB_PORT=9000', 'HUB_PROTO=ws']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, expected);
  const viaEnv = make(['-n', 'hub-py'], { HUB_HOST: '0.0.0.0', HUB_PORT: '9000', HUB_PROTO: 'ws' });
  assert.match(viaEnv.stdout, expected);
});

// Invariant: with neither variable set no flag is passed, so the hub's own defaults stay the only source.
test('make hub-py with no variables passes no flags', opts, () => {
  const r = make(['-n', 'hub-py'], { HOST: 'x', PORT: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^exec hub-py\/\.venv\/bin\/python -m code_inbox_hub\s*$/m);
  assert.doesNotMatch(r.stdout, /--host|--port|--proto/);
});

// Invariant: without the venv, hub-py and test-py fail (never skip) and say to run setup-py.
test('hub-py and test-py without a venv fail and name setup-py', opts, () => {
  for (const target of ['hub-py', 'test-py']) {
    const r = make([target, 'HUB_PY_VENV=/nonexistent/venv']);
    assert.notEqual(r.status, 0, target);
    assert.match(r.stderr, /run make setup-py/, target);
  }
});

// Invariant: setup-py with no python3 stops with a message instead of a stack trace.
test('setup-py without python fails with a message', opts, () => {
  const r = make(['setup-py', 'PYTHON=no-such-python']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no-such-python not found/);
});

// Invariant: bare make lists the Python targets (the help grep admits hyphenated names).
test('make help lists setup-py, hub-py and test-py', opts, () => {
  const r = make(['help']);
  assert.equal(r.status, 0, r.stderr);
  for (const name of ['setup-py', 'hub-py', 'test-py']) assert.match(r.stdout, new RegExp(`^  ${name} `, 'm'));
});

// Invariant: setup-py reads the minimum Python from hub-py/pyproject.toml's requires-python and stops early, naming
// the versions, when the interpreter is older (a copy of the Makefile beside a pyproject that asks for more).
test('setup-py refuses a Python older than requires-python', opts, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-py-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'hub-py'));
  fs.copyFileSync(path.join(ROOT, 'Makefile'), path.join(dir, 'Makefile'));
  fs.writeFileSync(path.join(dir, 'hub-py', 'pyproject.toml'), '[project]\nrequires-python = ">=99.0"\n');
  const r = spawnSync('make', ['-C', dir, 'setup-py'], { env: scrub(), encoding: 'utf8', timeout: 20000 });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /needs Python >=99\.0, found \d+\.\d+/);
  assert.equal(fs.existsSync(path.join(dir, 'hub-py', '.venv')), false, 'nothing was created');
});
