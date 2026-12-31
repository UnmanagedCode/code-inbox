import fs from 'node:fs/promises';
import http from 'node:http';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { CodedError } from './errors.js';

// The HTTP server: security headers on every answer, the request guard, JSON bodies, raw uploads, file downloads and
// the built UI.
// Check order for an /api request: route (404/405) → mutating: cross-site guard (403) → content type (415)
// → body (413/400) → handler. A raw route (an upload) checks Content-Length against its cap (413) instead of reading
// a JSON body, and its handler reads the request itself.
export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

// The largest JSON request accepted: well above BODY_MAX_BYTES even when every character of a body is escaped,
// so an oversize message body reaches the engine and is refused there (BODY_TOO_LARGE), as it is through MCP.
export const MAX_REQUEST_BYTES = 256 * 1024;

// How long an upload's body may go silent before the request is ended and its partial file removed: an idle limit, so
// a slow upload that keeps sending is never cut off, and one whose client went away (cc's proxy keeps the connection
// open after the browser cancels) does not wait forever.
export const UPLOAD_STALL_MS = 60_000;

export function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  if (res.headersSent) return res.end();
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type });
  res.end(text);
}

export const sendJson = (res, status, value) => sendText(res, status, JSON.stringify(value), 'application/json; charset=utf-8');

const JSON_TYPE = /^application\/json\s*(;|$)/i;
const OCTET_TYPE = /^application\/octet-stream$/i;

// A Content-Disposition naming `name` for a download: an ASCII fallback (anything else, quotes and backslashes become
// _) and the exact name in RFC 5987 percent-encoding.
export function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const exact = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${exact}`;
}

// Streams a held file as a download. A file gone since the handler looked (retention) answers 404 FILE_NOT_HELD.
async function sendFile(res, { path: file, size, name }) {
  let handle;
  try { handle = await fs.open(file, 'r'); } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return sendJson(res, 404, { error: 'this install does not hold that file', code: 'FILE_NOT_HELD' });
  }
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Content-Disposition': contentDisposition(name) });
  await pipeline(handle.createReadStream({ start: 0, end: size === 0 ? 0 : size - 1 }), res).catch(() => res.destroy());
}

// Why a mutating request is refused as cross-site, or null. A browser sends Sec-Fetch-Site; without it, a request
// carrying an Origin is refused, and one with neither (cc's server-side MCP call, curl) passes.
export function crossSiteRefusal(headers) {
  const site = headers['sec-fetch-site'];
  if (site !== undefined) return site === 'same-origin' || site === 'none' ? null : `Sec-Fetch-Site is ${site}`;
  return headers.origin === undefined ? null : 'an Origin without Sec-Fetch-Site';
}

// An empty body reads as {}.
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > MAX_REQUEST_BYTES) { over = true; reject(new CodedError('PAYLOAD_TOO_LARGE', `request body larger than ${MAX_REQUEST_BYTES} bytes`)); return; }
      chunks.push(c);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (over) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (text === '') return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new CodedError('BAD_REQUEST', 'body is not valid JSON')); }
    });
  });
}

const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.mjs': 'application/octet-stream', '.py': 'application/octet-stream' };
const SERVED_NAME = /^assets\/[A-Za-z0-9._-]+\.(js|css|svg|woff2|mjs|py)$/;

// Only the built shell and its assets are served (.mjs and .py are the hub downloads: octet-stream, so the page only
// saves them); the host's pluginBridge.js and pluginTheme.css are
// cc's to serve and answer 404 here.
async function serveStatic(res, distDir, urlPath) {
  const rel = urlPath === '/' || urlPath === '/index.html' ? 'index.html' : urlPath.replace(/^\//, '');
  if (rel !== 'index.html' && !SERVED_NAME.test(rel)) return sendText(res, 404, 'not found');
  let data;
  try { data = await fs.readFile(path.join(distDir, rel)); } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    if (rel === 'index.html') return sendText(res, 503, 'UI not built: run npm install in the plugin checkout');
    return sendText(res, 404, 'not found');
  }
  sendText(res, 200, data, rel === 'index.html' ? 'text/html; charset=utf-8' : TYPES[path.extname(rel)]);
}

const pathnameOf = (target) => { try { return new URL(target, 'http://localhost').pathname; } catch { return null; } };

// `routes`: [{method, path: RegExp, mutating?, raw?: {maxBytes}, handler({params, query, body, stream}) → value |
// {status, body} | {download: {path, size, name}}}]. A raw route is mutating and takes application/octet-stream: its
// handler gets the request as `stream`. `statusFor(err)` maps a thrown error to its HTTP status.
export function createServer({ routes, distDir, statusFor, uploadStallMs = UPLOAD_STALL_MS, log = console }) {
  async function dispatch(req, res) {
    const pathname = pathnameOf(req.url);
    if (pathname === null) return sendJson(res, 400, { error: 'malformed request target', code: 'BAD_REQUEST' });
    if (req.method === 'GET' && !pathname.startsWith('/api/')) return serveStatic(res, distDir, pathname);
    let allowed = false;
    for (const route of routes) {
      const m = route.path.exec(pathname);
      if (!m) continue;
      allowed = true;
      if (route.method !== req.method) continue;
      let body;
      if (route.raw) {
        // The body is not read on any refusal: the connection closes once the answer is out. A body that goes silent
        // for uploadStallMs ends the request (the handler's read fails, UPLOAD_STALLED, and removes what it wrote).
        // Only the body is watched: once it has all arrived, the handler takes as long as it needs.
        endAfterAnswer(req, res);
        req.setTimeout(uploadStallMs, () => {
          if (!req.complete) req.destroy(new CodedError('UPLOAD_STALLED', `the upload sent nothing for ${uploadStallMs} ms`));
        });
        req.once('end', () => req.setTimeout(0));
        const refusal = crossSiteRefusal(req.headers);
        if (refusal) return sendJson(res, 403, { error: `cross-site request refused: ${refusal}`, code: 'FORBIDDEN' });
        if (!OCTET_TYPE.test((req.headers['content-type'] ?? '').trim())) return sendJson(res, 415, { error: 'Content-Type must be application/octet-stream', code: 'UNSUPPORTED_MEDIA_TYPE' });
        const declared = req.headers['content-length'];
        if (declared !== undefined && Number(declared) > route.raw.maxBytes) return sendJson(res, 413, { error: `the file is larger than ${route.raw.maxBytes} bytes`, code: 'FILE_TOO_LARGE' });
      } else if (route.mutating) {
        const refusal = crossSiteRefusal(req.headers);
        if (refusal) return sendJson(res, 403, { error: `cross-site request refused: ${refusal}`, code: 'FORBIDDEN' });
        if (!JSON_TYPE.test(req.headers['content-type'] ?? '')) return sendJson(res, 415, { error: 'Content-Type must be application/json', code: 'UNSUPPORTED_MEDIA_TYPE' });
        body = await readJsonBody(req);
      }
      let params;
      try { params = m.slice(1).map(decodeURIComponent); } catch {
        return sendJson(res, 400, { error: 'a path segment is not valid percent-encoding', code: 'BAD_REQUEST' });
      }
      const query = new URL(req.url, 'http://localhost').searchParams;
      const out = await route.handler({ params, query, body, ...(route.raw ? { stream: req } : {}) });
      if (out && out.status && out.body) return sendJson(res, out.status, out.body);
      if (out && out.download) return sendFile(res, out.download);
      return sendJson(res, 200, out);
    }
    if (allowed) return sendJson(res, 405, { error: 'method not allowed', code: 'METHOD_NOT_ALLOWED' });
    return sendJson(res, 404, { error: 'not found', code: 'NOT_FOUND' });
  }

  // A raw upload whose body was not read to its end: answer with Connection: close, then drop the rest of it.
  function endAfterAnswer(req, res) {
    res.on('finish', () => { if (!req.complete) req.destroy(); });
    res.shouldKeepAlive = false;
  }

  const server = http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    dispatch(req, res).catch((err) => {
      if (!(err instanceof CodedError)) log.error('code-inbox: request failed:', err);
      const coded = err instanceof CodedError;
      sendJson(res, statusFor(err), { error: coded ? err.message : 'internal error', code: coded ? err.code : 'INTERNAL' });
    });
  });
  server.on('clientError', (err, socket) => {
    socket.on('error', () => {});
    if (socket.writable) {
      socket.end(`HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\nContent-Security-Policy: ${CSP}\r\nX-Content-Type-Options: nosniff\r\n\r\n`);
    }
  });
  // An upload of up to FILE_MAX_BYTES may take longer than Node's default request timeout; the server binds loopback.
  server.requestTimeout = 0;
  return server;
}
