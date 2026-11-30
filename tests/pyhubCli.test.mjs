import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadIdentity } from '../src/identity.js';
import { tmpDir } from './helpers.mjs';
import { PYTHON, PY_SKIP } from './hubImpls.mjs';
import { rawHubLink } from './hubHelpers.mjs';
import { waitFor } from './tcpHelpers.mjs';

// The command line of both hubs, the Node one (hub.js) and the Python one (python -m code_inbox_hub), spawned as real
// processes with a scrubbed environment and held to the same shared vectors (wire/vectors/cli.json). The Python half
// skips loudly when the Python hub is not installed (see hubImpls.mjs).

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const VECTORS = JSON.parse(fs.readFileSync(path.join(ROOT, 'wire', 'vectors', 'cli.json'), 'utf8')).cli;
const CLIS = [
  { name: 'node', cmd: process.execPath, args: [path.join(ROOT, 'hub.js')], usage: /usage: node hub\.js/ },
  { name: 'py', cmd: PYTHON, args: ['-m', 'code_inbox_hub'], usage: /usage: python -m code_inbox_hub/, skip: PY_SKIP },
];
const LISTENING = /^code-inbox hub listening on (?:ws:\/\/\[?)?([^\s\]]+?)\]?:(\d+)\/?$/;

// Spawns the CLI; `line` resolves its first stdout line, `done` its exit.
const CLI_BATCH = 8;

function start(cli, argv) {
  const child = spawn(cli.cmd, [...cli.args, ...argv], { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  let gotLine;
  const line = new Promise((r) => { gotLine = r; });
  child.stdout.on('data', (c) => { out += c; if (out.includes('\n')) gotLine(out.split('\n')[0]); });
  child.stderr.on('data', (c) => { err += c; });
  const done = once(child, 'close').then(([code, signal]) => ({ code, signal, out, err }));
  return { child, line, done, stderr: () => err };
}

// A listening hub on an ephemeral port, killed when the subtest ends.
async function listening(t, cli, argv) {
  const run = start(cli, argv);
  t.after(() => run.child.kill('SIGKILL'));
  const m = LISTENING.exec(await run.line);
  assert.ok(m, 'a listening line');
  return { ...run, host: m[1], port: Number(m[2]) };
}

for (const cli of CLIS) {
  test(`${cli.name} CLI`, async (t) => {
    // Invariant: the command line accepts exactly the vectors' flags (strict, no abbreviations, the last repeat
    // wins), refuses everything else with exit 2 and usage on stderr, prints help only on stdout with exit 0, and
    // listens (one line, nothing on stderr) for every accepted combination, and stops on SIGTERM with exit 0.
    await t.test('reproduces the cli vectors', { skip: cli.skip, timeout: 60_000 }, async (st) => {
      // Every child is killed when the subtest ends, so one that never reports (a timeout) is not left listening.
      const runs = [];
      st.after(() => { for (const r of runs) r.child.kill('SIGKILL'); });
      const results = [];
      // A few at a time: dozens of interpreters starting at once only slow each other down.
      for (let i = 0; i < VECTORS.length; i += CLI_BATCH) {
        results.push(...await Promise.all(VECTORS.slice(i, i + CLI_BATCH).map(async (c) => {
          const run = start(cli, c.argv);
          runs.push(run);
          if (c.outcome === 'listen') {
            await run.line;
            run.child.kill('SIGTERM');
          }
          return [c, await run.done];
        })));
      }
      for (const [c, r] of results) {
        const label = JSON.stringify(c.argv);
        if (c.outcome === 'usage') {
          assert.equal(r.code, 2, label);
          assert.equal(r.out, '', label);
          assert.match(r.err, cli.usage, label);
        } else if (c.outcome === 'help') {
          assert.equal(r.code, 0, label);
          assert.match(r.out, /^usage: /, label);
          assert.equal(r.err, '', label);
        } else {
          // hub.js installs its signal handlers after it prints: a SIGTERM that lands first ends it by the signal.
          assert.ok(r.code === 0 || (cli.name === 'node' && r.signal === 'SIGTERM'), `${label}: exit ${r.code} ${r.signal}: ${r.err}`);
          assert.match(r.out, c.proto === 'ws' ? /^code-inbox hub listening on ws:\/\/\S+:\d+\/\n$/ : /^code-inbox hub listening on (?!ws:)\S+:\d+\n$/, label);
          assert.equal(r.err, '', label);
        }
      }
    });

    // Invariant: on loopback (the default, or a named loopback host) the hub says nothing on stderr; it serves a
    // registration; SIGTERM and SIGINT both stop it with exit 0.
    for (const signal of ['SIGTERM', 'SIGINT']) {
      await t.test(`serves a registration on loopback and exits 0 on ${signal}`, { skip: cli.skip }, async (st) => {
        const hub = await listening(st, cli, ['--port', '0']);
        assert.equal(hub.host, '127.0.0.1');
        const link = await rawHubLink(hub.port, [await loadIdentity(tmpDir())]);
        st.after(() => link.destroy());
        assert.equal(link.frames.at(-1).t, 'ok');
        hub.child.kill(signal);
        const { code, err } = await hub.done;
        assert.equal(code, 0);
        assert.equal(err, '');
        await link.whenClosed;
      });
    }

    await t.test('--host localhost listens with nothing on stderr', { skip: cli.skip }, async (st) => {
      const hub = await listening(st, cli, ['--host', 'localhost', '--port', '0']);
      assert.equal(hub.host, 'localhost');
      hub.child.kill('SIGTERM');
      assert.equal((await hub.done).err, '');
    });

    // Invariant: with --proto ws, loopback stays silent (the tunnel case) and a non-loopback host still warns.
    await t.test('--proto ws: silent on loopback, a warning off it', { skip: cli.skip }, async (st) => {
      const quiet = await listening(st, cli, ['--proto', 'ws', '--port', '0']);
      quiet.child.kill('SIGTERM');
      assert.equal((await quiet.done).err, '');
      const loud = await listening(st, cli, ['--proto', 'ws', '--host', '0.0.0.0', '--port', '0']);
      await waitFor(() => loud.stderr().includes('\n'), 'the warning');
      loud.child.kill('SIGTERM');
      assert.match((await loud.done).err, /^code-inbox hub: 0\.0\.0\.0 is not loopback: the port is open to the network/);
    });

    // Invariant: a host that is not loopback is announced as open to the network, on stderr.
    await t.test('a non-loopback host warns on stderr', { skip: cli.skip }, async (st) => {
      const hub = await listening(st, cli, ['--host', '0.0.0.0', '--port', '0']);
      await waitFor(() => hub.stderr().includes('\n'), 'the warning');
      hub.child.kill('SIGTERM');
      const { code, err } = await hub.done;
      assert.equal(code, 0);
      assert.match(err, /^code-inbox hub: 0\.0\.0\.0 is not loopback: the port is open to the network/);
    });

    // Invariant: a port that cannot be bound is a message on stderr and a non-zero exit, never a hang.
    await t.test('a port already in use exits non-zero with a message', { skip: cli.skip }, async (st) => {
      const first = await listening(st, cli, ['--port', '0']);
      const second = await start(cli, ['--port', String(first.port)]).done;
      assert.notEqual(second.code, 0);
      assert.equal(second.out, '');
      assert.match(second.err, /EADDRINUSE|in use/i);
    });
  });
}
