import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hubAddr, startHub } from './hubHelpers.mjs';

// The hub implementations the hub tests run against: the Node hub in-process and the Python hub (hub-py/) as a
// subprocess, driven through a test harness (hub-py/tests/harness.py) for what the Node tests reach in-process: the
// stats and the accepted sockets to cork. `eachHub(title, fn)` runs `fn(t, impl)` once per implementation as
// subtests; the Python one is skipped with a visible reason when it is not installed (`make setup-py`), and the
// whole module throws instead when CODE_INBOX_REQUIRE_PYHUB=1.
//
// impl.start(t, {limits, port, proto}) → {hub: {stats(), close()}, port, addr, accepted}: `accepted[i]` has cork(),
// uncork() and writableLength() for the i-th accepted TCP socket (under the WebSocket with proto 'ws'); `addr` is the
// hub's connection address for `proto`. Every call may be awaited; the Python hub's are RPCs.

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HARNESS = path.join(ROOT, 'hub-py', 'tests', 'harness.py');
const REQUIRE = process.env.CODE_INBOX_REQUIRE_PYHUB === '1';
const ACCEPTED_MAX = 16;

// ---- the Node hub, in-process ----

const nodeImpl = {
  name: 'node',
  async start(t, { limits, port, proto } = {}) {
    const accepted = [];
    const createServer = (onConn) => net.createServer((s) => {
      accepted.push({ cork: () => s.cork(), uncork: () => s.uncork(), writableLength: () => s.writableLength });
      onConn(s);
    });
    const started = await startHub(t, { limits, createServer, proto, ...(port === undefined ? {} : { port }) });
    return { ...started, accepted };
  },
};

// ---- the Python hub, as a subprocess ----

function pythonUnavailable() {
  const python = process.env.CODE_INBOX_PYTHON || path.join(ROOT, 'hub-py', '.venv', 'bin', 'python');
  const probe = spawnSync(python, ['-c', 'import cryptography, code_inbox_hub'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  if (probe.error) return { reason: probe.error.code === 'ENOENT' ? `${python} not found` : String(probe.error.message) };
  if (probe.status !== 0) return { reason: (probe.stderr.trim().split('\n').at(-1) || `exit ${probe.status}`) };
  return { python };
}

const found = pythonUnavailable();
if (found.reason && REQUIRE) throw new Error(`the Python hub is required (CODE_INBOX_REQUIRE_PYHUB=1) but unavailable: ${found.reason}`);

const pyImpl = {
  name: 'py',
  skip: found.reason ? `Python hub unavailable (${found.reason}): run make setup-py` : undefined,
  async start(t, { limits, port = 0, proto = 'tcp' } = {}) {
    const child = spawn(found.python, [HARNESS, '--port', String(port), '--proto', proto, '--limits', JSON.stringify(limits ?? {})], { env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => { child.stdin.end(); child.kill('SIGKILL'); });
    const pending = new Map();
    let next = 0;
    let buffered = '';
    let onListening;
    const listening = new Promise((resolve, reject) => {
      onListening = resolve;
      child.once('exit', (code, signal) => {
        const err = new Error(`the Python hub exited (${code ?? signal}) before it answered`);
        reject(err);
        for (const { reject: r } of pending.values()) r(err);
      });
    });
    child.stdout.on('data', (chunk) => {
      buffered += chunk;
      for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        const m = /^listening (\d+)$/.exec(line);
        if (m) { onListening(Number(m[1])); continue; }
        const reply = JSON.parse(line);
        const p = pending.get(reply.id);
        pending.delete(reply.id);
        if (reply.error) p.reject(new Error(reply.error)); else p.resolve(reply.ok);
      }
    });
    const bound = await listening;
    const rpc = (op, i) => new Promise((resolve, reject) => {
      const id = next++;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, op, i })}\n`);
    });
    const accepted = Array.from({ length: ACCEPTED_MAX }, (_, i) => ({
      cork: () => rpc('cork', i), uncork: () => rpc('uncork', i), writableLength: () => rpc('writableLength', i),
    }));
    return { hub: { stats: () => rpc('stats'), close: () => rpc('close') }, port: bound, addr: hubAddr(bound, proto), accepted };
  },
};

export const PYTHON = found.python;
export const PY_SKIP = pyImpl.skip;
export const HUB_IMPLS = [nodeImpl, pyImpl];

// `test(title, fn)` once per implementation, as subtests of one test with the original title.
export const eachHub = (title, fn) => test(title, async (t) => {
  for (const impl of HUB_IMPLS) await t.test(impl.name, { skip: impl.skip }, (st) => fn(st, impl));
});
