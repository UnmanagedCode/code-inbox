import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, fileUrl, uploadFile } from './api';
import { FakeXhr } from './test/fakeXhr';

const INBOX = 'a'.repeat(32);
const MSG = 'b'.repeat(32);

afterEach(() => { FakeXhr.all = []; });

describe('uploadFile', () => {
  // Invariant: an upload POSTs the file itself as application/octet-stream to the inbox's relative files URL with the
  // percent-encoded name, reports progress, and resolves the file message.
  it('posts raw bytes with the name in the query, reports progress, resolves the answer', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const file = new Blob(['hello']);
    const progress: number[][] = [];
    const up = uploadFile(INBOX, file, 'Q3 report+final.txt', (loaded, total) => progress.push([loaded, total]));
    const x = FakeXhr.last!;
    expect([x.method, x.url, x.headers['content-type'], x.sent]).toEqual(['POST', `api/inboxes/${INBOX}/files?name=Q3%20report%2Bfinal.txt`, 'application/octet-stream', file]);
    x.progress(2, 5);
    x.answer(200, { id: MSG, inbox: INBOX, file: { name: 'Q3 report+final.txt', size: 5, sha256: 'c'.repeat(64) } });
    expect(await up.done).toEqual({ id: MSG, inbox: INBOX, file: { name: 'Q3 report+final.txt', size: 5, sha256: 'c'.repeat(64) } });
    expect(progress).toEqual([[2, 5]]);
  });

  // Invariant: a refusal rejects with its code and status; a cut-off upload (cc's request timeout answers 408) says
  // so; abort() cancels the request and rejects with CANCELLED.
  it('rejects a refusal with its code, a 408 as a timeout, and an abort as CANCELLED', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const refused = uploadFile(INBOX, new Blob(['x']), 'x', () => {});
    FakeXhr.last!.answer(413, { error: 'the file is larger than 1073741824 bytes', code: 'FILE_TOO_LARGE' });
    await expect(refused.done).rejects.toMatchObject({ code: 'FILE_TOO_LARGE', status: 413 });
    const slow = uploadFile(INBOX, new Blob(['x']), 'x', () => {});
    FakeXhr.last!.answer(408, undefined);
    await expect(slow.done).rejects.toMatchObject({ code: 'UPLOAD_TIMEOUT', status: 408 });
    const cancelled = uploadFile(INBOX, new Blob(['x']), 'x', () => {});
    cancelled.abort();
    expect(FakeXhr.last!.aborted).toBe(true);
    await expect(cancelled.done).rejects.toBeInstanceOf(ApiError);
    await expect(cancelled.done).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('file routes', () => {
  // Invariant: fetch and delete POST to the message's relative file routes; the download URL is relative.
  it('fetchFile, removeFile and fileUrl use the relative per-message file routes', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { urls.push(url); return new Response(JSON.stringify({ state: 'queued', have: 0, error: null }), { status: 200 }); }));
    await api.fetchFile(INBOX, MSG);
    await api.removeFile(INBOX, MSG);
    expect(urls).toEqual([`api/inboxes/${INBOX}/messages/${MSG}/file/fetch`, `api/inboxes/${INBOX}/messages/${MSG}/file/delete`]);
    expect(fileUrl(INBOX, MSG)).toBe(`api/inboxes/${INBOX}/messages/${MSG}/file`);
  });
});
