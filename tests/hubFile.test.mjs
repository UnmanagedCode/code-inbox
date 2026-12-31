import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeHub } from '../scripts/hubFiles.mjs';
import { cliSuite, listening } from './hubCliSuite.mjs';
import { exchangeThrough, stage } from './hubFileHelpers.mjs';
import { hubAddr } from './hubHelpers.mjs';
import { tmpDir } from './helpers.mjs';

// The Node hub as one downloadable file (scripts/hubFiles.mjs → nodeHub), run from a folder that holds nothing else.
// Needs `npm install` (the build uses Vite).

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NAME = 'code-inbox-hub.mjs';
const source = await nodeHub();
const { dir } = stage(NAME, source);
const cli = { name: 'node file', cmd: process.execPath, args: [NAME], cwd: dir, usage: /usage: node code-inbox-hub\.mjs /, sigtermRace: true };

// Invariant: the downloaded file owes everything the checkout's command line does, its usage line naming the file.
cliSuite(cli);

// Invariant: the file needs Node and nothing else, and carries no path of the machine that built it.
test('the built file imports only node: modules and names no build path', () => {
  const imported = [...source.matchAll(/^\s*(?:import|export)\b[^'"`\n]*?(?:from\s+)?["']([^"']+)["']/gm), ...source.matchAll(/\b(?:import|require)\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
  assert.ok(imported.length > 0, 'imports were found');
  assert.deepEqual(imported.filter((s) => !s.startsWith('node:')), []);
  assert.ok(!source.includes(ROOT), 'the checkout path is in the bundle');
});

// Invariant: a hub started through a symlinked folder runs (a silent exit 0 is the failure), from the downloaded file
// and from a checkout alike.
for (const [title, target, file] of [['the downloaded file', dir, NAME], ['hub.js in a checkout', ROOT, 'hub.js']]) {
  test(`${title} starts through a symlinked folder`, { timeout: 20_000 }, async (t) => {
    const link = path.join(tmpDir(), 'link');
    fs.symlinkSync(target, link);
    const hub = await listening(t, { cmd: process.execPath, args: [path.join(link, file)] }, ['--port', '0']);
    assert.ok(hub.port > 0);
  });
}

// Invariant: installs talk through the downloaded file, over tcp and over ws.
for (const proto of ['tcp', 'ws']) {
  test(`two installs exchange a message through the file over ${proto}`, { timeout: 30_000 }, async (t) => {
    const hub = await listening(t, cli, ['--port', '0', '--proto', proto]);
    await exchangeThrough(t, hubAddr(hub.port, proto));
  });
}
