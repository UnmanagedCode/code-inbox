// A stand-in XMLHttpRequest for upload tests (stub it with vi.stubGlobal): it records what the code under test asks
// of it, and the test plays the network (`progress`, `answer`). `FakeXhr.all` keeps every instance made.
export class FakeXhr {
  static all: FakeXhr[] = [];
  static get last() { return FakeXhr.all.at(-1) ?? null; }
  method = '';
  url = '';
  headers: Record<string, string> = {};
  sent: unknown = undefined;
  status = 0;
  responseText = '';
  aborted = false;
  upload: { onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() { FakeXhr.all.push(this); }
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; }
  send(body: unknown) { this.sent = body; }
  abort() { this.aborted = true; this.onabort?.(); }
  progress(loaded: number, total: number) { this.upload.onprogress?.({ loaded, total, lengthComputable: true }); }
  answer(status: number, body: unknown) { this.status = status; this.responseText = body === undefined ? '' : JSON.stringify(body); this.onload?.(); }
}
