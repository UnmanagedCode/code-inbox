import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hubFacts, pythonHub } from '../scripts/hubFiles.mjs';
import { cliSuite, listening } from './hubCliSuite.mjs';
import { exchangeThrough, stage } from './hubFileHelpers.mjs';
import { PYTHON, PY_SKIP } from './hubImpls.mjs';
import { hubAddr } from './hubHelpers.mjs';
import { tmpDir } from './helpers.mjs';

// The Python hub as one downloadable file (scripts/hubFiles.mjs → pythonHub), run from a folder that holds nothing
// else. Needs no node_modules, so `make test-py` needs no `npm install`.

const NAME = 'code-inbox-hub.py';
const { dir, file } = stage(NAME, pythonHub());
const cli = { name: 'py file', cmd: PYTHON, args: [NAME], cwd: dir, usage: /usage: python3 code-inbox-hub\.py /, skip: PY_SKIP };
const opts = { skip: PY_SKIP, timeout: 30_000 };

// A temp folder for PYTHONPATH holding `files` ({relative path: text}).
function onPath(files) {
  const root = tmpDir();
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}

const python = (args, env = {}) => spawnSync(PYTHON, args, { cwd: dir, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20_000 });

// Invariant: the downloaded file owes everything the checkout's command line does, its usage line naming the file.
cliSuite(cli);

// Invariant: installs talk through the downloaded file, over tcp and over ws.
for (const proto of ['tcp', 'ws']) {
  test(`two installs exchange a message through the file over ${proto}`, opts, async (t) => {
    const hub = await listening(t, cli, ['--port', '0', '--proto', proto]);
    await exchangeThrough(t, hubAddr(hub.port, proto));
  });
}

// Invariant: the file runs its own code_inbox_hub, never one found on the path.
test('a code_inbox_hub on PYTHONPATH is never used', opts, () => {
  const PYTHONPATH = onPath({ 'code_inbox_hub/__init__.py': 'raise RuntimeError("the decoy was imported")\n' });
  const r = python([NAME, '--help'], { PYTHONPATH });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^usage: python3 code-inbox-hub\.py /);
});

// Each refusal: exit 1 (2 stays usage), a message on stderr, nothing on stdout, no traceback.
function refused(r) {
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, '');
  assert.doesNotMatch(r.stderr, /Traceback/);
  assert.match(r.stderr, /^code-inbox hub: needs /);
  return r.stderr;
}

// Invariant: without a usable cryptography the file says so and gives the pip command for the interpreter that ran it.
test('it refuses when cryptography is missing', opts, () => {
  const err = refused(python(['-S', NAME]));
  assert.match(err, /it is not installed for /);
  assert.ok(err.includes(`${PYTHON} -m pip install --upgrade 'cryptography>=42'`), err);
});

test('it refuses a cryptography older than required', opts, () => {
  const PYTHONPATH = onPath({
    'cryptography/__init__.py': '__version__ = "41.0.7"\n',
    'cryptography/hazmat/__init__.py': '',
    'cryptography/hazmat/primitives/__init__.py': '',
    'cryptography/hazmat/primitives/asymmetric/__init__.py': '',
    'cryptography/hazmat/primitives/asymmetric/ed25519.py': 'class Ed25519PublicKey:\n    pass\n',
  });
  const err = refused(python([NAME], { PYTHONPATH }));
  assert.match(err, /version 41\.0\.7 is installed/);
  assert.ok(err.includes(`${PYTHON} -m pip install --upgrade 'cryptography>=42'`), err);
});

test('it refuses a cryptography that does not load', opts, () => {
  const PYTHONPATH = onPath({
    'cryptography/__init__.py': '__version__ = "99.0"\n',
    'cryptography/hazmat/__init__.py': 'raise ImportError("the native module is broken")\n',
  });
  const err = refused(python([NAME], { PYTHONPATH }));
  assert.match(err, /it does not load \(the native module is broken\)/);
  assert.ok(err.includes(`${PYTHON} -m pip install --upgrade 'cryptography>=42'`), err);
});

// Invariant: a Python below the required version is refused by name, before anything else is loaded.
test('it refuses an older Python than required', opts, () => {
  const pyproject = '[project]\nrequires-python = ">=99.0"\ndependencies = ["cryptography>=42"]\n';
  const newer = stage(NAME, pythonHub(pyproject));
  const err = refused(python([newer.file]));
  assert.match(err, /needs Python 99\.0 or newer; this is Python \d+\.\d+\.\d+ \(/);
});

// Invariant: an old Python can parse the whole file, so it reaches the version message instead of a SyntaxError.
test('the file parses as Python 3.7', opts, () => {
  const r = python(['-c', 'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), feature_version=(3, 7))', file]);
  assert.equal(r.status, 0, r.stderr);
});

// Invariant: a requirement written in a form the build does not understand fails the build, naming the field, instead
// of shipping a file that checks the wrong thing.
test('hubFacts refuses an unsupported requires-python or dependency form', () => {
  const toml = (requires, dependencies) => `[project]\nrequires-python = ${requires}\ndependencies = ${dependencies}\n`;
  const ok = hubFacts(toml('">=3.11"', '["cryptography>=42"]'));
  assert.equal(ok.python, '3.11');
  assert.equal(ok.cryptography, '42');
  for (const requires of ['">=3.11,<4"', '"~=3.11"', '"==3.11.*"']) assert.throws(() => hubFacts(toml(requires, '["cryptography>=42"]')), /requires-python/, requires);
  for (const deps of ['["cryptography"]', '["cryptography>=42,<50"]', '["cryptography>=42", "attrs>=1"]', '[]']) assert.throws(() => hubFacts(toml('">=3.11"', deps)), /dependencies/, deps);
});
