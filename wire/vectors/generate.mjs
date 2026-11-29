// Regenerates records.json, kinds.json and proofs.json from fixed Ed25519 seeds: `node wire/vectors/generate.mjs`.
// Ed25519 signing is deterministic, so the output is stable. Each record case states whether a hub should accept it
// (`want`), and a case that is no announce may state whether it decodes at all (`wantOk`); the script refuses to write
// if Node's own verdict differs, so a vector never pins an accident. A case without `want` pins whatever Node does
// (both hubs verify with OpenSSL, so they agree). Kind cases (kinds.json) state their verdict (`ok`) the same way.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fingerprint } from '../../src/identity.js';
import { ANNOUNCE_MAX_BYTES, BODY_MAX_BYTES, FILE_MAX_BYTES, FILE_NAME_MAX_BYTES, RECORD_FIELD_KINDS, RECORD_MAX_BYTES, TS_MAX, decodeRecord } from '../../src/records.js';
import { proofBytes, verifyProofs } from '../../src/transport/handshake.js';

const here = (f) => new URL(f, import.meta.url);

// ---- keys
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const seedOf = (n) => crypto.createHash('sha256').update(`code-inbox wire vectors ${n}`).digest();
function keyOf(n) {
  const seed = seedOf(n);
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' });
  const publicRaw = Buffer.from(crypto.createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url');
  return { seed, publicRaw, fp: fingerprint(publicRaw), sign: (bytes) => crypto.sign(null, bytes, privateKey) };
}
const A = keyOf(1);
const B = keyOf(2);

// ---- records
const DOMAIN = Buffer.from('code-inbox/v1\0', 'utf8');
const b64 = (b) => Buffer.from(b).toString('base64url');
const J = JSON.stringify;
const announce = (key, o = {}) => ({ type: 'announce', signer: key.fp, ts: 1700000000000, name: 'alice', ...o });

// An envelope as text. `payloadBytes` are signed; every part can be overridden to break it.
function envelope(key, payload, o = {}) {
  const payloadBytes = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : J(payload), 'utf8');
  const sig = o.sig ?? key.sign(Buffer.concat([DOMAIN, payloadBytes]));
  const parts = { v: o.v ?? '1', key: J(o.key ?? b64(key.publicRaw)), payload: J(o.payload ?? b64(payloadBytes)), sig: J(b64(sig)) };
  if (o.text) return Buffer.from(o.text(parts), 'utf8');
  return Buffer.from(`{"v":${parts.v},"key":${parts.key},"payload":${parts.payload},"sig":${parts.sig}}`, 'utf8');
}

const cases = [];
const add = (name, bytes, want, wantOk) => cases.push({ name, bytes, want, wantOk });
const flip = (s, i) => s.slice(0, i) + (s[i] === 'A' ? 'B' : 'A') + s.slice(i + 1);

add('a valid announce', envelope(A, announce(A)), true);
add('a valid announce by another key', envelope(B, announce(B, { name: 'bob' })), true);
add('a name of 32 characters', envelope(A, announce(A, { name: 'a'.repeat(32) })), true);
add('a name of 33 characters', envelope(A, announce(A, { name: 'a'.repeat(33) })), false);
add('an empty name', envelope(A, announce(A, { name: '' })), false);
add('a name starting with a dash', envelope(A, announce(A, { name: '-x' })), false);
add('a name with a space', envelope(A, announce(A, { name: 'a b' })), false);
add('a name with a trailing newline', envelope(A, announce(A, { name: 'name\n' })), false);
add('a name with a non-ASCII letter', envelope(A, announce(A, { name: 'ålice' })), false);
add('a name that is not a string', envelope(A, announce(A, { name: 7 })), false);
add('a name written with \\u escapes is the decoded name', envelope(A, `{"type":"announce","signer":"${A.fp}","ts":1,"name":"\\u0061lice"}`), true);
add('a type written with \\u escapes is the decoded type', envelope(A, `{"type":"\\u0061nnounce","signer":"${A.fp}","ts":1,"name":"alice"}`), true);
add('a lone surrogate escape in a name', envelope(A, `{"type":"announce","signer":"${A.fp}","ts":1,"name":"a\\ud800"}`), false);
add('an extra field (addr)', envelope(A, announce(A, { addr: '1.2.3.4:5' })), false);
add('a missing name', envelope(A, { type: 'announce', signer: A.fp, ts: 1 }), false);
add('a __proto__ key is an extra field', envelope(A, `{"type":"announce","signer":"${A.fp}","ts":1,"name":"alice","__proto__":{}}`), false);
add('a duplicate payload key keeps the last value', envelope(A, `{"type":"announce","signer":"${A.fp}","ts":1,"name":"bad name","name":"alice"}`), true);
add('a duplicate payload key whose last value is bad', envelope(A, `{"type":"announce","signer":"${A.fp}","ts":1,"name":"alice","name":"bad name"}`), false);
add('payload whitespace is allowed (the signature covers the bytes)', envelope(A, `  {"type" : "announce", "signer":"${A.fp}",\n"ts":1,"name":"alice"} `), true);
add('payload keys in another order', envelope(A, `{"name":"alice","ts":1,"signer":"${A.fp}","type":"announce"}`), true);

// ts
const withTs = (text) => envelope(A, `{"type":"announce","signer":"${A.fp}","ts":${text},"name":"alice"}`);
add('ts 0', withTs('0'), true);
add('ts TS_MAX', withTs(String(TS_MAX)), true);
add('ts TS_MAX + 1', withTs(String(TS_MAX + 1)), false);
add('ts 1e3 is the integer 1000', withTs('1e3'), true);
add('ts 1000.0 is the integer 1000', withTs('1000.0'), true);
add('ts 1.5', withTs('1.5'), false);
add('ts -1', withTs('-1'), false);
add('ts -0 (negative zero is 0)', withTs('-0'));
add('ts 2^53 + 1 (unsafe)', withTs('9007199254740993'), false);
add('ts 1e400 (Infinity)', withTs('1e400'), false);
add('ts as a string', withTs('"1"'), false);
add('ts true', withTs('true'), false);
add('ts null', withTs('null'), false);
add('no ts', envelope(A, { type: 'announce', signer: A.fp, name: 'alice' }), false);

// payload problems
add('a payload with a BOM', envelope(A, Buffer.concat([Buffer.from('efbbbf', 'hex'), Buffer.from(J(announce(A)))])), false);
add('a payload that is invalid UTF-8', envelope(A, Buffer.concat([Buffer.from(J(announce(A))), Buffer.from([0xff])])), false);
add('a payload that is not JSON', envelope(A, 'nope'), false);
add('a payload that is an array', envelope(A, '[]'), false);
add('a payload that is null', envelope(A, 'null'), false);
add('a payload that is a number', envelope(A, '1'), false);
add('a payload of an unknown type', envelope(A, announce(A, { type: 'nope' })), false);
add('a payload type that is Object.prototype\'s', envelope(A, announce(A, { type: 'constructor' })), false);
add('a payload without a signer', envelope(A, { type: 'announce', ts: 1, name: 'alice' }), false);
add('a signer that is not the key\'s fingerprint', envelope(A, announce(A, { signer: B.fp })), false);
add('a signer in uppercase hex', envelope(A, announce(A, { signer: A.fp.toUpperCase() })), false);
add('a signer with a trailing newline', envelope(A, announce(A, { signer: `${A.fp}\n` })), false);

// signatures
const good = envelope(A, announce(A));
const goodEnv = JSON.parse(good.toString());
const sigBytes = Buffer.from(goodEnv.sig, 'base64url');
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const S = BigInt(`0x${Buffer.from(sigBytes.subarray(32)).reverse().toString('hex')}`);
const sPlusL = Buffer.from((S + L).toString(16).padStart(64, '0'), 'hex').reverse();
add('a signature with a flipped bit', envelope(A, announce(A), { sig: Buffer.concat([sigBytes.subarray(0, 10), Buffer.from([sigBytes[10] ^ 1]), sigBytes.subarray(11)]) }), false);
add('a signature of S + L (non-canonical S)', envelope(A, announce(A), { sig: Buffer.concat([sigBytes.subarray(0, 32), sPlusL]) }), false);
add('a signature by another key', envelope(A, announce(A), { sig: B.sign(Buffer.concat([DOMAIN, Buffer.from(J(announce(A)))])) }), false);
add('a signature over the payload without the domain prefix', envelope(A, announce(A), { sig: crypto.sign(null, Buffer.from(J(announce(A))), crypto.createPrivateKey({ key: Buffer.concat([PKCS8, A.seed]), format: 'der', type: 'pkcs8' })) }), false);
add('a signature of 63 bytes', envelope(A, announce(A), { sig: sigBytes.subarray(0, 63) }), false);
add('a signature of 65 bytes', envelope(A, announce(A), { sig: Buffer.concat([sigBytes, Buffer.from([0])]) }), false);
add('a payload changed after signing', envelope(A, announce(A), { payload: b64(Buffer.from(J(announce(A, { name: 'mallory' })))) }), false);

// the identity point as the key: a signature of R = identity, S = 0 verifies for every message under the
// unrestricted verification equation. Pinned as Node (OpenSSL) behaves; a hub's verifier must agree.
const identityPoint = Buffer.alloc(32); identityPoint[0] = 1;
const smallOrder = { publicRaw: identityPoint, fp: fingerprint(identityPoint), sign: () => Buffer.concat([identityPoint, Buffer.alloc(32)]) };
add('the identity point as the key, signature (identity, 0)', envelope(smallOrder, announce(smallOrder)));
add('a small-order key with an ordinary signature', envelope(smallOrder, announce(smallOrder), { sig: sigBytes }), false);

// keys
add('a key of 31 bytes', envelope(A, announce(A), { key: b64(A.publicRaw.subarray(0, 31)) }), false);
add('a key of 33 bytes', envelope(A, announce(A), { key: b64(Buffer.concat([A.publicRaw, Buffer.from([0])])) }), false);
add('a key that is not on the curve', envelope(A, announce(A), { key: b64(Buffer.alloc(32, 0xff)) }), false);

// envelope forms
add('the envelope with spaces', envelope(A, announce(A), { text: (p) => `{"v": 1, "key": ${p.key}, "payload": ${p.payload}, "sig": ${p.sig}}` }), false);
add('the envelope keys reordered', envelope(A, announce(A), { text: (p) => `{"key":${p.key},"v":1,"payload":${p.payload},"sig":${p.sig}}` }), false);
add('the envelope with v 1.0', envelope(A, announce(A), { v: '1.0' }), false);
add('the envelope with v 1e0', envelope(A, announce(A), { v: '1e0' }), false);
add('the envelope with v true', envelope(A, announce(A), { v: 'true' }), false);
add('the envelope with v "1"', envelope(A, announce(A), { v: '"1"' }), false);
add('the envelope with v 2', envelope(A, announce(A), { v: '2' }), false);
add('the envelope with a duplicate key', envelope(A, announce(A), { text: (p) => `{"v":1,"key":"x","key":${p.key},"payload":${p.payload},"sig":${p.sig}}` }), false);
add('the envelope with an extra key', envelope(A, announce(A), { text: (p) => `{"v":1,"key":${p.key},"payload":${p.payload},"sig":${p.sig},"x":1}` }), false);
add('the envelope without sig', envelope(A, announce(A), { text: (p) => `{"v":1,"key":${p.key},"payload":${p.payload}}` }), false);
add('the envelope followed by a newline', envelope(A, announce(A), { text: (p) => `{"v":1,"key":${p.key},"payload":${p.payload},"sig":${p.sig}}\n` }), false);
add('the envelope preceded by a space', envelope(A, announce(A), { text: (p) => ` {"v":1,"key":${p.key},"payload":${p.payload},"sig":${p.sig}}` }), false);
add('the envelope preceded by a BOM', Buffer.concat([Buffer.from('efbbbf', 'hex'), good]), false);
add('the envelope with a \\u-escaped key name', envelope(A, announce(A), { text: (p) => `{"\\u0076":1,"key":${p.key},"payload":${p.payload},"sig":${p.sig}}` }), false);
add('the envelope as an array', Buffer.from('[1,2,3,4]'), false);
add('the envelope as null', Buffer.from('null'), false);
add('the envelope that is not JSON', Buffer.from('{"v":1,'), false);
add('empty bytes', Buffer.alloc(0), false);
add('invalid UTF-8 bytes', Buffer.from([0xff, 0xfe, 0xfd]), false);

// base64url forms. A payload of a length whose base64url has spare bits lets the last character carry non-zero ones.
function sparePayload() {
  for (let pad = 0; pad < 4; pad++) {
    const text = J(announce(A)) + ' '.repeat(pad);
    if (Buffer.byteLength(text) % 3 !== 0) return Buffer.from(text);
  }
  throw new Error('no padding found');
}
const spare = sparePayload();
const spareB64 = b64(spare);
const bump = (s) => { const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'; return s.slice(0, -1) + alphabet[(alphabet.indexOf(s.at(-1)) + 1) % 64]; };
add('a payload with spare bits, canonical', envelope(A, spare), true);
add('the same payload with non-zero trailing bits', envelope(A, spare, { payload: bump(spareB64) }), false);
const whole = (() => { for (let pad = 0; ; pad++) { const t = J(announce(A)) + ' '.repeat(pad); if (Buffer.byteLength(t) % 3 === 0) return Buffer.from(t); } })();
add('a payload of whole 3-byte groups, canonical', envelope(A, whole), true);
add('the same payload with a length of 1 mod 4', envelope(A, whole, { payload: `${b64(whole)}A` }), false);
add('the payload with = padding', envelope(A, spare, { payload: `${spareB64}=` }), false);
// A key whose base64url holds - or _, which standard base64 writes as + or /.
const C = (() => { for (let n = 200; n < 400; n++) { const k = keyOf(n); if (/[-_]/.test(b64(k.publicRaw))) return k; } throw new Error('no key'); })();
add('a key whose base64url holds - or _, canonical', envelope(C, announce(C)), true);
add('the same key in standard base64 (+ and /)', envelope(C, announce(C), { key: b64(C.publicRaw).replace(/-/g, '+').replace(/_/g, '/') }), false);
add('the key with = padding', envelope(A, announce(A), { key: `${b64(A.publicRaw)}=` }), false);
add('the key with non-zero trailing bits', envelope(A, announce(A), { key: bump(b64(A.publicRaw)) }), false);
add('the payload as the empty string', envelope(A, announce(A), { payload: '' }), false);

// size caps. Padding the payload with whitespace keeps it valid JSON and signed. The envelope's length is
// c + ceil(4n/3) for an n-byte payload, so some totals cannot occur; `largestUpTo` and `smallestFrom` take the
// nearest announce on either side of a cap.
const byPad = (pad) => envelope(A, J(announce(A)) + ' '.repeat(pad));
const largestUpTo = (cap) => { let best; for (let pad = 0; ; pad++) { const b = byPad(pad); if (b.length > cap) return best; best = b; } };
const smallestFrom = (n) => { for (let pad = 0; ; pad++) { const b = byPad(pad); if (b.length >= n) return b; } };
const under = largestUpTo(ANNOUNCE_MAX_BYTES);
const over = smallestFrom(ANNOUNCE_MAX_BYTES + 1);
if (ANNOUNCE_MAX_BYTES - under.length > 3 || over.length - ANNOUNCE_MAX_BYTES > 3) throw new Error('the cap is not bracketed closely');
add(`the largest announce within ANNOUNCE_MAX_BYTES (${under.length} bytes)`, under, true);
add(`the smallest announce over ANNOUNCE_MAX_BYTES (${over.length} bytes)`, over, false);
add('an announce of about 2 x ANNOUNCE_MAX_BYTES', smallestFrom(2 * ANNOUNCE_MAX_BYTES), false);

// other types: valid records that are not announces
const inboxId = crypto.createHash('sha256').update(`code-inbox/shared\0${A.fp}\0${'1'.repeat(32)}`).digest('hex').slice(0, 32);
add('a valid msg (not an announce)', envelope(A, { type: 'msg', signer: A.fp, ts: 1, inbox: '2'.repeat(32), body: 'hello' }), false);
add('a valid inbox-create (not an announce)', envelope(A, { type: 'inbox-create', signer: A.fp, ts: 1, inbox: inboxId, nonce: '1'.repeat(32), name: 'team' }), false);
add('a valid invite (not an announce)', envelope(A, { type: 'invite', signer: A.fp, ts: 1, to: B.fp, kind: 'shared', inbox: inboxId, nonce: '1'.repeat(32) }), false);
add('an invalid msg (empty body)', envelope(A, { type: 'msg', signer: A.fp, ts: 1, inbox: '2'.repeat(32), body: '' }), false, false);

// msg.file: a file manifest. The hub judges announces only; these pin what every reader decodes (wantOk).
const SHA = 'ab'.repeat(32);
const fileMsg = (file, o = {}) => envelope(A, { type: 'msg', signer: A.fp, ts: 1, inbox: '2'.repeat(32), body: 'see file', file, ...o });
const mf = (o = {}) => ({ name: 'report.pdf', size: 1234, sha256: SHA, ...o });
add('a msg with a file', fileMsg(mf()), false, true);
add('a msg with a file and an empty body', fileMsg(mf(), { body: '' }), false, true);
add('a msg with an empty body and no file', envelope(A, { type: 'msg', signer: A.fp, ts: 1, inbox: '2'.repeat(32), body: '' }), false, false);
add('a shared msg with a file', fileMsg(mf(), { epoch: 0, prev: null }), false, true);
add('a file of FILE_MAX_BYTES', fileMsg(mf({ size: FILE_MAX_BYTES })), false, true);
add('a file of FILE_MAX_BYTES + 1', fileMsg(mf({ size: FILE_MAX_BYTES + 1 })), false, false);
add('an empty file', fileMsg(mf({ size: 0 })), false, true);
add('a file of negative size', fileMsg(mf({ size: -1 })), false, false);
add('a file size that is not an integer', fileMsg(mf({ size: 1.5 })), false, false);
add('an uppercase sha256', fileMsg(mf({ sha256: SHA.toUpperCase() })), false, false);
add('a sha256 of 63 hex', fileMsg(mf({ sha256: SHA.slice(1) })), false, false);
for (const name of ['.', '..', 'a/b', 'a\\b', 'a\u0001b', 'a\u007fb', '']) add(`a file named ${J(name)}`, fileMsg(mf({ name })), false, false);
add('a file named ...', fileMsg(mf({ name: '...' })), false, true);
add('a file named .hidden', fileMsg(mf({ name: '.hidden' })), false, true);
const multibyte = (n) => 'é'.repeat(Math.floor(n / 2)) + 'a'.repeat(n % 2);
add(`a file name of FILE_NAME_MAX_BYTES UTF-8 bytes (multibyte)`, fileMsg(mf({ name: multibyte(FILE_NAME_MAX_BYTES) })), false, true);
add(`a file name of FILE_NAME_MAX_BYTES + 1 UTF-8 bytes (multibyte)`, fileMsg(mf({ name: multibyte(FILE_NAME_MAX_BYTES + 1) })), false, false);
add('a file name with a lone surrogate', envelope(A, `{"type":"msg","signer":"${A.fp}","ts":1,"inbox":"${'2'.repeat(32)}","body":"x","file":{"name":"a\\ud800","size":1,"sha256":"${SHA}"}}`), false, false);
add('an extra key inside file', fileMsg({ ...mf(), mime: 'text/plain' }), false, false);
add('a file without sha256', fileMsg({ name: 'a', size: 1 }), false, false);
add('a file that is an array', fileMsg([]), false, false);
add('a file that is null', fileMsg(null), false, false);

// A record over RECORD_MAX_BYTES is refused before anything is parsed; a stand-in of that size.
cases.push({ name: 'bytes over RECORD_MAX_BYTES', repeat: { hex: '20', n: RECORD_MAX_BYTES + 1 }, bytes: Buffer.alloc(RECORD_MAX_BYTES + 1, 0x20), want: false });

// Small-order points as R or as the key, valid under the unrestricted verification equation. Node's OpenSSL refuses
// them (a hub's verifier must agree, whatever OpenSSL it links), so each is pinned: `a` is the key's secret scalar,
// so S = k·a mod L with k = SHA-512(R || A || message) makes (R = identity, S) satisfy S·B = R + k·A.
const P25519 = 2n ** 255n - 19n;
const le = (b) => BigInt(`0x${Buffer.from(b).reverse().toString('hex')}`);
const leBytes = (n, len) => Buffer.from(n.toString(16).padStart(len * 2, '0'), 'hex').reverse();
const scalarOf = (key) => { const h = crypto.createHash('sha512').update(key.seed).digest().subarray(0, 32); h[0] &= 248; h[31] &= 127; h[31] |= 64; return le(h); };
const encodeY = (y) => leBytes(y, 32);
const forgedWithR = (key, R, payloadObj) => {
  const payloadBytes = Buffer.from(J(payloadObj), 'utf8');
  const k = le(crypto.createHash('sha512').update(R).update(key.publicRaw).update(Buffer.concat([DOMAIN, payloadBytes])).digest()) % L;
  return envelope(key, payloadBytes, { sig: Buffer.concat([R, leBytes((k * scalarOf(key)) % L, 32)]) });
};
cases.push({ name: 'an honest key with R = the identity point, S = k·a', bytes: forgedWithR(A, encodeY(1n), announce(A)), want: false });
cases.push({ name: 'an honest key with R = the identity point in its non-canonical encoding (y = p + 1)', bytes: forgedWithR(A, encodeY(P25519 + 1n), announce(A)), want: false });
const identityNonCanonical = encodeY(P25519 + 1n);
const smallOrderNc = { publicRaw: identityNonCanonical, fp: fingerprint(identityNonCanonical), sign: () => Buffer.concat([encodeY(1n), Buffer.alloc(32)]) };
cases.push({ name: 'the identity point in its non-canonical encoding as the key, signature (identity, 0)', bytes: envelope(smallOrderNc, announce(smallOrderNc)), want: false });

const records = cases.map((c) => {
  const d = decodeRecord(c.bytes);
  const announces = d.ok && d.payload.type === 'announce';
  if (c.want !== undefined && c.want !== announces) throw new Error(`"${c.name}": expected announce=${c.want}, Node says ${announces} (${d.reason ?? 'ok'}: ${d.detail ?? ''})`);
  if (c.wantOk !== undefined && c.wantOk !== d.ok) throw new Error(`"${c.name}": expected decodeOk=${c.wantOk}, Node says ${d.ok} (${d.reason ?? 'ok'}: ${d.detail ?? ''})`);
  const out = { name: c.name };
  if (c.repeat) out.repeat = c.repeat; else out.hex = c.bytes.toString('hex');
  return { ...out, decodeOk: d.ok, nodeReason: d.ok ? null : d.reason, announce: announces };
});
if (!records.some((r) => r.nodeReason === 'TOO_LARGE')) throw new Error('no TOO_LARGE case');

fs.writeFileSync(here('records.json'), `${J({
  description: 'Record vectors shared by every hub implementation. hex: the bytes of one record (or repeat: n bytes of the hex byte). decodeOk and nodeReason: what the Node codec (decodeRecord) says, for the Node runner only. announce: whether a hub must treat the bytes as a valid announce (decodeOk and type announce). A hub asserts only announce.',
  records,
}, null, 1)}\n`);

// ---- record field kinds: the readings of a field value every implementation shares, each with its stated verdict.
const kinds = [];
const kind = (k, name, value, ok) => {
  if (RECORD_FIELD_KINDS[k](value) !== ok) throw new Error(`kind ${k} "${name}": expected ${ok}, Node says ${!ok}`);
  kinds.push({ kind: k, name, value, ok });
};
kind('text', 'the empty string', '', true);
kind('text', 'BODY_MAX_BYTES of ASCII', 'a'.repeat(BODY_MAX_BYTES), true);
kind('text', 'BODY_MAX_BYTES + 1 of ASCII', 'a'.repeat(BODY_MAX_BYTES + 1), false);
kind('text', 'BODY_MAX_BYTES of UTF-8 in 2-byte characters', 'é'.repeat(BODY_MAX_BYTES / 2), true);
kind('text', 'one 2-byte character past BODY_MAX_BYTES', 'é'.repeat(BODY_MAX_BYTES / 2) + 'a', false);
kind('text', 'a lone surrogate counts 3 bytes (at the cap)', 'a'.repeat(BODY_MAX_BYTES - 3) + '\ud800', true);
kind('text', 'a lone surrogate counts 3 bytes (over the cap)', 'a'.repeat(BODY_MAX_BYTES - 2) + '\ud800', false);
kind('text', 'a number', 7, false);
kind('text', 'null', null, false);
const file = (o = {}) => ({ name: 'a.txt', size: 1, sha256: SHA, ...o });
kind('file', 'a manifest', file(), true);
kind('file', 'keys in another order', { sha256: SHA, size: 1, name: 'a.txt' }, true);
kind('file', 'size 0', file({ size: 0 }), true);
kind('file', 'size FILE_MAX_BYTES', file({ size: FILE_MAX_BYTES }), true);
kind('file', 'size FILE_MAX_BYTES + 1', file({ size: FILE_MAX_BYTES + 1 }), false);
kind('file', 'size -1', file({ size: -1 }), false);
kind('file', 'size 1.5', file({ size: 1.5 }), false);
kind('file', 'size true', file({ size: true }), false);
kind('file', 'size as a string', file({ size: '1' }), false);
kind('file', 'an uppercase sha256', file({ sha256: SHA.toUpperCase() }), false);
kind('file', 'a sha256 of 63 hex', file({ sha256: SHA.slice(1) }), false);
kind('file', 'a sha256 of 65 hex', file({ sha256: `${SHA}a` }), false);
kind('file', 'a sha256 with a trailing newline', file({ sha256: `${SHA}\n` }), false);
for (const name of ['', '.', '..', 'a/b', '/', 'a\\b', 'a\u0000b', 'a\u001fb', 'a\u007fb', 'a\nb', 'name\n', 'a\ud800', '\udc00b']) kind('file', `name ${J(name)}`, file({ name }), false);
for (const name of ['...', '.a', 'a.', 'a b', 'résumé.pdf', 'a\u0080b', '日本語.txt', '\u{1f600}.png']) kind('file', `name ${J(name)}`, file({ name }), true);
kind('file', 'a name of FILE_NAME_MAX_BYTES UTF-8 bytes', file({ name: multibyte(FILE_NAME_MAX_BYTES) }), true);
kind('file', 'a name of FILE_NAME_MAX_BYTES + 1 UTF-8 bytes', file({ name: multibyte(FILE_NAME_MAX_BYTES + 1) }), false);
kind('file', 'a name of FILE_NAME_MAX_BYTES ASCII', file({ name: 'a'.repeat(FILE_NAME_MAX_BYTES) }), true);
kind('file', 'a name of FILE_NAME_MAX_BYTES + 1 ASCII', file({ name: 'a'.repeat(FILE_NAME_MAX_BYTES + 1) }), false);
kind('file', 'a name that is a number', file({ name: 7 }), false);
kind('file', 'an extra key', { ...file(), mime: 'x' }, false);
kind('file', 'a missing key', { name: 'a', size: 1 }, false);
kind('file', 'an array', [], false);
kind('file', 'null', null, false);
kind('file', 'a string', 'a.txt', false);

fs.writeFileSync(here('kinds.json'), `${J({
  description: 'Record field kind vectors shared by every implementation: kind is a field kind of wire/spec.json, value a parsed JSON value, ok whether that kind accepts it.',
  kinds,
}, null, 1)}\n`);

// ---- proofs
const keys = Array.from({ length: 20 }, (_, i) => keyOf(100 + i));
const privOf = (k) => crypto.createPrivateKey({ key: Buffer.concat([PKCS8, k.seed]), format: 'der', type: 'pkcs8' });
const N1 = 'a1'.repeat(32);
const N2 = 'b2'.repeat(32);
const proof = (k, role, pn, vn, bound) => ({ key: k.publicRaw.toString('hex'), sig: k.sign(proofBytes(role, pn, vn, bound)).toString('hex') });
const hexIds = (ids) => ids.map(({ key, sig }) => ({ key: Buffer.from(key, 'hex'), sig: Buffer.from(sig, 'hex') }));

const proofBytesCases = [
  ['hub', N1, N2, ''],
  ['dial', N1, N2, A.fp],
  ['dial', N1, N2, ''],
  ['accept', N2, N1, [A.fp, B.fp].sort().join(',')],
].map(([role, proverNonce, verifierNonce, bound]) => ({ role, proverNonce, verifierNonce, bound, hex: proofBytes(role, proverNonce, verifierNonce, bound).toString('hex') }));

const vp = [];
const addVp = (name, role, pn, vn, bound, ids, want) => {
  const got = verifyProofs(hexIds(ids), role, pn, vn, bound);
  if (JSON.stringify(got) !== JSON.stringify(want(ids))) throw new Error(`proof case "${name}": Node says ${J(got)}`);
  vp.push({ name, role, proverNonce: pn, verifierNonce: vn, bound, ids, fps: got });
};
const fpsOf = (ids) => ids.map((i) => fingerprint(Buffer.from(i.key, 'hex')));
const one = [proof(keys[0], 'hub', N1, N2, '')];
addVp('one valid proof', 'hub', N1, N2, '', one, fpsOf);
addVp('two valid proofs', 'hub', N1, N2, '', keys.slice(0, 2).map((k) => proof(k, 'hub', N1, N2, '')), fpsOf);
addVp('sixteen valid proofs (TCP_MAX_IDENTITIES)', 'hub', N1, N2, '', keys.slice(0, 16).map((k) => proof(k, 'hub', N1, N2, '')), fpsOf);
addVp('seventeen proofs', 'hub', N1, N2, '', keys.slice(0, 17).map((k) => proof(k, 'hub', N1, N2, '')), () => null);
addVp('no proofs', 'hub', N1, N2, '', [], () => null);
addVp('a proof for another role', 'hub', N1, N2, '', [proof(keys[0], 'dial', N1, N2, '')], () => null);
addVp('a proof for other nonces (swapped)', 'hub', N1, N2, '', [proof(keys[0], 'hub', N2, N1, '')], () => null);
addVp('a proof for another prover nonce', 'hub', N1, N2, '', [proof(keys[0], 'hub', N2, N2, '')], () => null);
addVp('a proof for another bound', 'hub', N1, N2, '', [proof(keys[0], 'hub', N1, N2, A.fp)], () => null);
addVp('a repeated key', 'hub', N1, N2, '', [proof(keys[0], 'hub', N1, N2, ''), proof(keys[1], 'hub', N1, N2, ''), proof(keys[0], 'hub', N1, N2, '')], () => null);
addVp('one bad proof among good ones', 'hub', N1, N2, '', [proof(keys[0], 'hub', N1, N2, ''), proof(keys[1], 'dial', N1, N2, '')], () => null);
addVp('a signature by another key', 'hub', N1, N2, '', [{ key: keys[0].publicRaw.toString('hex'), sig: proof(keys[1], 'hub', N1, N2, '').sig }], () => null);
addVp('a record-domain signature over the same text is no proof', 'hub', N1, N2, '', [{ key: keys[0].publicRaw.toString('hex'), sig: crypto.sign(null, Buffer.concat([DOMAIN, proofBytes('hub', N1, N2, '').subarray(proofBytes('hub', N1, N2, '').length - 0)]), privOf(keys[0])).toString('hex') }], () => null);
const good1 = proof(keys[0], 'hub', N1, N2, '');
const s1 = Buffer.from(good1.sig, 'hex');
const s1S = BigInt(`0x${Buffer.from(s1.subarray(32)).reverse().toString('hex')}`);
addVp('a signature of S + L', 'hub', N1, N2, '', [{ key: good1.key, sig: Buffer.concat([s1.subarray(0, 32), Buffer.from((s1S + L).toString(16).padStart(64, '0'), 'hex').reverse()]).toString('hex') }], () => null);
addVp('a dial proof bound to a target', 'dial', N1, N2, A.fp, [proof(keys[0], 'dial', N1, N2, A.fp)], fpsOf);
addVp('an accept proof bound to the sorted fingerprints', 'accept', N2, N1, [keys[0].fp, keys[1].fp].sort().join(','), [proof(keys[0], 'accept', N2, N1, [keys[0].fp, keys[1].fp].sort().join(',')), proof(keys[1], 'accept', N2, N1, [keys[0].fp, keys[1].fp].sort().join(','))], fpsOf);

fs.writeFileSync(here('proofs.json'), `${J({
  description: 'Handshake proof vectors from fixed seeds. keys: seed → public key and fingerprint (hex). proofBytes: the exact bytes signed. verifyProofs: ids (hex key and sig) → the proven fingerprints in order, or null.',
  keys: keys.slice(0, 3).map((k) => ({ seed: k.seed.toString('hex'), publicKey: k.publicRaw.toString('hex'), fp: k.fp })),
  signatures: proofBytesCases.slice(0, 1).map((c) => ({ ...c, key: keys[0].seed.toString('hex'), sig: keys[0].sign(Buffer.from(c.hex, 'hex')).toString('hex') })),
  proofBytes: proofBytesCases,
  verifyProofs: vp,
}, null, 1)}\n`);
console.log(`${records.length} record cases, ${vp.length} proof cases`);
