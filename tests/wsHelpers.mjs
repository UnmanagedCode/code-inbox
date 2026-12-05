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

// A TCP server in front of `targetPort`, standing in for a code-hub share: it reads each upgrade head and forwards the
// connection only when the head passes the gate, else answers `401 Unauthorized`. The gate wants `Authorization: Basic
// base64(basic)` when `basic` ("user:password") is given, and `__hubauth=<token>` in the request-line query when `token`
// is. It strips `__hubauth` from the request line before forwarding, as code-hub does. `stats` counts both outcomes.
export async function gateProxy(t, targetPort, { basic = null, token = null } = {}) {
  const stats = { forwarded: 0, refused: 0 };
  const sockets = new Set();
  const srv = net.createServer((client) => {
    sockets.add(client);
    client.on('error', () => {});
    let buf = Buffer.alloc(0);
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const head = buf.subarray(0, end).toString('latin1');
      const auth = /^authorization: (.*)$/im.exec(head)?.[1];
      const target = /^GET (\S+) HTTP\/1\.1/.exec(head)?.[1] ?? '/';
      const qi = target.indexOf('?');
      const params = (qi < 0 ? '' : target.slice(qi + 1)).split('&');
      const given = params.find((p) => p.startsWith('__hubauth='))?.slice('__hubauth='.length);
      const passes = (basic === null || auth === `Basic ${Buffer.from(basic).toString('base64')}`) && (token === null || given === token);
      if (!passes) {
        stats.refused += 1;
        client.end('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="share"\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      stats.forwarded += 1;
      const rest = params.filter((p) => !p.startsWith('__hubauth=')).join('&');
      const forwarded = `${qi < 0 ? target : target.slice(0, qi)}${rest ? `?${rest}` : ''}`;
      const up = net.connect({ host: '127.0.0.1', port: targetPort });
      sockets.add(up);
      up.on('error', () => client.destroy());
      client.on('error', () => up.destroy());
      up.write(Buffer.concat([Buffer.from(head.replace(/^GET \S+/, `GET ${forwarded}`), 'latin1'), buf.subarray(end)]));
      client.pipe(up);
      up.pipe(client);
    };
    client.on('data', onData);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.close(); for (const s of sockets) s.destroy(); });
  return { port: srv.address().port, stats };
}
