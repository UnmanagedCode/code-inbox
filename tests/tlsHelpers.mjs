import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { wsAccept } from '../src/transport/ws.js';

// TLS fixtures for tests, with no openssl and no committed keys: a self-signed certificate built in pure JS (a minimal
// DER encoder), and a TLS front end that terminates TLS and forwards the bytes to a plain listener, as a tunnel does.

const der = (tag, body) => {
  const n = body.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
};
const seq = (...parts) => der(0x30, Buffer.concat(parts));
const oid = (s) => {
  const [a, b, ...rest] = s.split('.').map(Number);
  const arc = (n) => { const o = [n & 0x7f]; for (n >>= 7; n > 0; n >>= 7) o.unshift((n & 0x7f) | 0x80); return o; };
  return der(0x06, Buffer.from([a * 40 + b, ...rest.flatMap(arc)]));
};
const name = () => seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from('code-inbox test')))));
const ext = (id, critical, value) => seq(oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value));

/**
 * A self-signed P-256 certificate → {key, cert} (PEM). Subject alternative names: `dns` names and `ips` literals.
 * The validity is fixed (year 2000 to 2099), so no test depends on the wall clock.
 */
export function selfSignedCert({ dns = [], ips = [] } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const sigAlg = seq(oid('1.2.840.10045.4.3.2'));
  const serial = crypto.randomBytes(8);
  serial[0] &= 0x7f;
  serial[0] |= 0x01;
  const names = [
    ...dns.map((d) => der(0x82, Buffer.from(d))),
    ...ips.map((ip) => der(0x87, Buffer.from(ip.split('.').map(Number)))),
  ];
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    sigAlg,
    name(),
    seq(der(0x17, Buffer.from('000101000000Z')), der(0x18, Buffer.from('20991231235959Z'))),
    name(),
    Buffer.from(publicKey.export({ type: 'spki', format: 'der' })),
    der(0xa3, seq(
      ext('2.5.29.19', true, seq(der(0x01, Buffer.from([0xff])))),
      ext('2.5.29.17', false, seq(...names)),
    )),
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const cert = seq(tbs, sigAlg, der(0x03, Buffer.concat([Buffer.from([0]), sig])));
  const pem = `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: pem };
}

/**
 * A TLS server on a loopback ephemeral port (ALPN http/1.1) that pipes every connection to 127.0.0.1:`targetPort`.
 * Closed by `t`'s cleanup. → {port}.
 */
export async function tlsFront(t, targetPort, { key, cert }) {
  const sockets = new Set();
  const srv = tls.createServer({ key, cert, ALPNProtocols: ['http/1.1'] }, (client) => {
    const up = net.connect({ host: '127.0.0.1', port: targetPort });
    for (const s of [client, up]) { sockets.add(s); s.on('error', () => { client.destroy(); up.destroy(); }); }
    client.pipe(up);
    up.pipe(client);
  });
  srv.on('tlsClientError', () => {});
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.close(); for (const s of sockets) s.destroy(); });
  return { port: srv.address().port };
}

/**
 * A TLS server on a loopback ephemeral port that answers the WebSocket upgrade itself instead of forwarding it:
 * `reply` 'upgrade-then-close' completes the upgrade (101) and closes before any hello; any other string is written
 * as the raw HTTP response, then the connection ends. Closed by `t`'s cleanup. → {port}.
 */
export async function tlsReply(t, { key, cert }, reply) {
  const sockets = new Set();
  const srv = tls.createServer({ key, cert, ALPNProtocols: ['http/1.1'] }, (c) => {
    sockets.add(c);
    c.on('error', () => {});
    c.once('data', (d) => {
      const wsKey = /^sec-websocket-key: (.*)$/im.exec(d.toString('latin1'))?.[1]?.trim();
      c.end(reply === 'upgrade-then-close' ? `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(wsKey)}\r\n\r\n` : reply);
    });
  });
  srv.on('tlsClientError', () => {});
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.close(); for (const s of sockets) s.destroy(); });
  return { port: srv.address().port };
}
