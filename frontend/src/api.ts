import { HUB } from './hubFacts';
import type { ActivateResult, FileState, Message, OperatorView, Session, State } from './types';

// A refused request: `code` is the backend's machine code (e.g. NOT_MEMBER), when it sent one.
export class ApiError extends Error {
  readonly code: string | null;
  readonly status: number;
  constructor(message: string, code: string | null, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// Every URL is relative: the page is served under /plugins/<id>/ and may sit behind any proxy.
async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(typeof json.error === 'string' ? json.error : `request failed (${res.status})`, typeof json.code === 'string' ? json.code : null, res.status);
  return json as T;
}

const seg = encodeURIComponent;

export const api = {
  state: () => call<State>('GET', 'api/state'),
  messages: (inbox: string) => call<{ inbox: string; messages: Message[] }>('GET', `api/inboxes/${seg(inbox)}/messages`),
  sessions: () => call<{ sessions: Session[] }>('GET', 'api/sessions'),
  setName: (name: string) => call('POST', 'api/identity', { name }),
  setShare: (dir: string) => call('POST', 'api/share', { dir }),
  setNetwork: (cfg: { listen: { host?: string; port?: number | string; proto?: 'tcp' | 'ws' } | null; connections: string[] }) => call('POST', 'api/network', cfg),
  importCard: (card: string) => call<{ fp: string; name: string; shown: boolean }>('POST', 'api/contacts', { card }),
  announce: () => call('POST', 'api/announce'),
  invite: (to: string) => call('POST', 'api/invites', { to }),
  respondInvite: (id: string, accept: boolean) => call('POST', `api/invites/${seg(id)}/respond`, { accept }),
  createInbox: (name: string) => call('POST', 'api/inboxes', { name }),
  inviteMember: (inbox: string, to: string) => call('POST', `api/inboxes/${seg(inbox)}/invites`, { to }),
  requestJoin: (inbox: string) => call('POST', `api/inboxes/${seg(inbox)}/join`),
  respondJoin: (id: string, accept: boolean) => call('POST', `api/join-requests/${seg(id)}/respond`, { accept }),
  deleteInbox: (inbox: string) => call<{ id: string }>('POST', `api/inboxes/${seg(inbox)}/delete`),
  leaveInbox: (inbox: string) => call<{ id: string }>('POST', `api/inboxes/${seg(inbox)}/leave`),
  removeMember: (inbox: string, fp: string) => call('POST', `api/inboxes/${seg(inbox)}/members/${seg(fp)}/remove`),
  send: (inbox: string, body: string) => call<{ id: string; inbox: string }>('POST', `api/inboxes/${seg(inbox)}/messages`, { body }),
  createOperator: (name: string, startPrompt: string) => call<{ operator: OperatorView }>('POST', 'api/operators', { name, startPrompt }),
  updateOperator: (id: string, name: string, startPrompt: string) => call<{ operator: OperatorView }>('POST', `api/operators/${seg(id)}/update`, { name, startPrompt }),
  deleteOperator: (id: string) => call<{ id: string }>('POST', `api/operators/${seg(id)}/delete`),
  activateOperator: (id: string) => call<ActivateResult>('POST', `api/operators/${seg(id)}/activate`),
  assignInbox: (inbox: string, operatorId: string | null) => call('POST', `api/inboxes/${seg(inbox)}/operator`, { operatorId }),
  setDefaultOperator: (operatorId: string | null) => call('POST', 'api/default-operator', { operatorId }),
  fetchFile: (inbox: string, msg: string) => call<{ state: FileState; have: number; error: string | null }>('POST', `api/inboxes/${seg(inbox)}/messages/${seg(msg)}/file/fetch`),
  removeFile: (inbox: string, msg: string) => call<{ state: FileState }>('POST', `api/inboxes/${seg(inbox)}/messages/${seg(msg)}/file/delete`),
};

// Where a held file downloads from (relative, like every URL here).
export const fileUrl = (inbox: string, msg: string) => `api/inboxes/${seg(inbox)}/messages/${seg(msg)}/file`;

// Where a single-file hub downloads from: build-time names only.
export const hubFileUrl = (kind: 'node' | 'python') => `assets/${HUB.files[kind]}`;

export interface SentFile { id: string; inbox: string; file: { name: string; size: number; sha256: string } }

// Uploads `file` as a file message named `name`: its raw bytes (application/octet-stream), through XMLHttpRequest
// because fetch reports no upload progress. `onProgress(loaded, total)` follows the upload; `abort()` cancels it.
// `done` rejects with an ApiError: the backend's refusal, UPLOAD_TIMEOUT when cc's server cut the request off (408:
// it holds one request open for a bounded time, README → Known limitations), CANCELLED after abort(), NETWORK when
// the connection failed.
export function uploadFile(inbox: string, file: Blob, name: string, onProgress: (loaded: number, total: number) => void): { done: Promise<SentFile>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const done = new Promise<SentFile>((resolve, reject) => {
    xhr.open('POST', `api/inboxes/${seg(inbox)}/files?name=${seg(name)}`);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded, e.total); };
    xhr.onload = () => {
      let json: { error?: unknown; code?: unknown } = {};
      try { json = JSON.parse(xhr.responseText); } catch { /* a proxy's answer */ }
      if (xhr.status >= 200 && xhr.status < 300) { resolve(json as SentFile); return; }
      if (xhr.status === 408) { reject(new ApiError('the upload took longer than cc lets one request run', 'UPLOAD_TIMEOUT', 408)); return; }
      reject(new ApiError(typeof json.error === 'string' ? json.error : `upload failed (${xhr.status})`, typeof json.code === 'string' ? json.code : null, xhr.status));
    };
    xhr.onerror = () => reject(new ApiError('the upload failed on the network', 'NETWORK', 0));
    xhr.onabort = () => reject(new ApiError('the upload was cancelled', 'CANCELLED', 0));
    xhr.send(file);
  });
  return { done, abort: () => xhr.abort() };
}

// "CODE: message" for a refusal, else the error's message.
export const describe = (e: unknown) => (e instanceof ApiError ? `${e.code ?? `HTTP ${e.status}`}: ${e.message}` : e instanceof Error ? e.message : String(e));
