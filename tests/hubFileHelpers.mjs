import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers.mjs';
import { netNode } from './netHelpers.mjs';
import { personal, settle, waitFor } from './tcpHelpers.mjs';

// What the two single-file hub suites (hubFile.test.mjs, hubFilePy.test.mjs) share.

// `source` alone in an empty temp folder, as a person who only downloaded it has it → {dir, file}.
export function stage(name, source) {
  const dir = fs.realpathSync(tmpDir('code-inbox-hubfile-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return { dir, file };
}

// Two whole installs connected only to the hub at `addr` become a personal inbox and exchange a message.
export async function exchangeThrough(t, addr) {
  const node = (name) => netNode(name, { listen: null, connections: [addr] });
  const alice = await node('alice');
  const bob = await node('bob');
  t.after(async () => { await alice.close(); await bob.close(); });
  await waitFor(() => [alice, bob].every((n) => n.transport.stats().connections[0]?.state === 'up'), 'both on the hub');
  await bob.engine.importCard(alice.card());
  await settle([alice, bob]);
  const inbox = await personal(alice, bob);
  await alice.engine.sendMessage(inbox, 'through the single file');
  await waitFor(() => bob.engine.messages(inbox).length === 1, 'the message');
  assert.deepEqual(bob.engine.messages(inbox).map((m) => m.body), ['through the single file']);
}
