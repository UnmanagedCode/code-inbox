import net from 'node:net';
import { wsClient } from '../src/transport/ws.js';
import { rawConn } from './tcpHelpers.mjs';

// Raw protocol connections over WebSocket (src/transport/ws.js), for listeners and hubs whose proto is `ws`.

// rawConnect's twin: a WebSocket client to 127.0.0.1:`port` (`path`, default '/'), as a rawConn. `conn.raw` is the
// TCP socket under it (its bytesRead counts the framing too).
export async function rawWsConnect(port, opts, { path = '/' } = {}) {
  const raw = net.connect({ host: '127.0.0.1', port });
  await new Promise((resolve, reject) => { raw.once('connect', resolve); raw.once('error', reject); });
  const conn = rawConn(wsClient({ socket: raw, host: '127.0.0.1', port, path }), opts);
  conn.raw = raw;
  return conn;
}
