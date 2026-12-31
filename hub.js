// The hub's command-line entry: `node hub.js --host H --port P --proto tcp|ws` (docs/hub.md → Running the hub). Thin wiring over
// src/hub/hub.js, behind a direct-run guard like server.js. Imports nothing of the plugin host.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import net from 'node:net';
import { HUB_DEFAULT_PORT, createHub, isLoopbackHost, validateHubListen } from './src/hub/hub.js';

// The usage line names the file that was run: the downloadable single file has its own name.
const USAGE = `usage: node ${path.basename(process.argv[1] ?? 'hub.js')} [--host HOST] [--port PORT] [--proto PROTO]
  --host   the address to listen on (default 127.0.0.1; 0.0.0.0 or an interface IP exposes the hub)
  --port   the TCP port (default ${HUB_DEFAULT_PORT}; 0 = ephemeral)
  --proto  tcp (default) or ws: ws accepts WebSocket upgrades, for a TLS tunnel (cloudflared, Tailscale Funnel) to front`;

// The listen config from argv, or null after printing why (and the usage) to stderr.
function config(argv) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, strict: true, options: { host: { type: 'string' }, port: { type: 'string' }, proto: { type: 'string' }, help: { type: 'boolean' } } }));
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return null;
  }
  if (values.help) { console.log(USAGE); process.exit(0); }
  const port = values.port === undefined ? HUB_DEFAULT_PORT : /^\d{1,5}$/.test(values.port) ? Number(values.port) : NaN;
  try {
    return validateHubListen({ host: values.host ?? '127.0.0.1', port, proto: values.proto ?? 'tcp' });
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return null;
  }
}

async function main() {
  const cfg = config(process.argv.slice(2));
  if (!cfg) process.exit(2);
  const hub = createHub(cfg);
  const { host, port } = await hub.listen();
  // The address a local client dials: host:port, or ws://HOST:PORT/ (an IPv6 host bracketed).
  console.log(`code-inbox hub listening on ${cfg.proto === 'ws' ? `ws://${net.isIPv6(host) ? `[${host}]` : host}:${port}/` : `${host}:${port}`}`);
  if (!isLoopbackHost(host)) console.warn(`code-inbox hub: ${host} is not loopback: the port is open to the network and its traffic (records and metadata) is plaintext; to expose the hub over TLS, keep it on loopback and front it with a tunnel (--proto ws)`);
  const stop = () => { hub.close(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

// Resolved: import.meta.url is the real file, and argv[1] may reach it through a symlink.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
