import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { GROUP_GAP_MS, MessageList } from './MessageList';
import type { FileView, Message } from '../types';

const HOSTILE = ['<img src=x onerror=alert(1)>', 'javascript:alert(1)', '<script>alert(1)</script>', '<a href="javascript:alert(1)">click</a>'];
const SELF = 'a'.repeat(64);
const T0 = 1_700_000_000_000;
const msg = (body: string, i: number, name: string | null = '<b>mallory</b>'): Message => ({
  id: `id${i}`, seq: i + 1, ts: 1_700_000_000_000, body, sender: { fp: `${i}`.repeat(64).slice(0, 64), name }, file: null,
});

// Invariant: peer-written bodies and names become literal text, never markup or a link.
describe('MessageList', () => {
  it('renders hostile bodies and names as literal text', () => {
    const { container } = render(<MessageList messages={HOSTILE.map((b, i) => msg(b, i))} selfFp={SELF} inboxId="i" onChange={() => {}} />);
    const items = within(screen.getByRole('list', { name: 'Messages' })).getAllByRole('listitem');
    expect(items).toHaveLength(HOSTILE.length);
    HOSTILE.forEach((b, i) => expect(items[i].querySelector('.body')?.textContent).toBe(b));
    expect(container.querySelectorAll('img, script, a, b, iframe')).toHaveLength(0);
    expect(screen.getAllByText(/<b>mallory<\/b>/)).toHaveLength(HOSTILE.length);
  });

  it('shows a sender whose name is not shown by fingerprint', () => {
    render(<MessageList messages={[msg('hi', 7, null)]} selfFp={SELF} inboxId="i" onChange={() => {}} />);
    expect(screen.getByText(`[${'7'.repeat(16)}]`)).toBeTruthy();
  });

  const from = (fp: string, name: string, ts: number, body: string, i: number): Message => ({ id: `g${i}`, seq: i, ts, body, sender: { fp: fp.repeat(64), name }, file: null });

  // Invariant: a sender's consecutive messages within GROUP_GAP_MS share one head; a gap beyond it or another
  // sender starts a new one; every body still renders.
  it('groups consecutive messages from one sender', () => {
    const msgs = [
      from('b', 'bob', T0, 'one', 1),
      from('b', 'bob', T0 + 60_000, 'two', 2),
      from('c', 'carol', T0 + 90_000, 'three', 3),
      from('b', 'bob', T0 + 120_000, 'four', 4),
      from('b', 'bob', T0 + 120_000 + GROUP_GAP_MS + 1, 'five', 5),
    ];
    render(<MessageList messages={msgs} selfFp={SELF} inboxId="i" onChange={() => {}} now={T0} />);
    expect(screen.getAllByText(/^bob \[/)).toHaveLength(3);
    expect(screen.getAllByText(/^carol \[/)).toHaveLength(1);
    ['one', 'two', 'three', 'four', 'five'].forEach((b) => expect(screen.getByText(b)).toBeTruthy());
  });

  // Invariant: data-own marks exactly this install's messages (the styling contract for "own").
  it('marks own messages', () => {
    render(<MessageList messages={[from('a', 'alice', T0, 'mine', 1), from('b', 'bob', T0 + 1, 'theirs', 2)]} selfFp={SELF} inboxId="i" onChange={() => {}} now={T0} />);
    const [mine, theirs] = screen.getAllByRole('listitem');
    expect(mine.hasAttribute('data-own')).toBe(true);
    expect(theirs.hasAttribute('data-own')).toBe(false);
  });

  // Invariant: each head's <time> carries the exact instant machine-readably.
  it('time elements carry the message instant', () => {
    const msgs = [from('b', 'bob', T0, 'x', 1), from('c', 'carol', T0 + 5000, 'y', 2)];
    const { container } = render(<MessageList messages={msgs} selfFp={SELF} inboxId="i" onChange={() => {}} now={T0} />);
    const times = [...container.querySelectorAll('time')].map((t) => Date.parse(t.getAttribute('datetime')!));
    expect(times).toEqual([T0, T0 + 5000]);
  });

  // Invariant: a gap of exactly GROUP_GAP_MS still groups (the boundary is inclusive).
  it('groups at exactly GROUP_GAP_MS', () => {
    render(<MessageList messages={[from('b', 'bob', T0, 'one', 1), from('b', 'bob', T0 + GROUP_GAP_MS, 'two', 2)]} selfFp={SELF} inboxId="i" onChange={() => {}} now={T0} />);
    expect(screen.getAllByText(/^bob \[/)).toHaveLength(1);
  });

  // ---- file cards ----

  const INBOX = 'e'.repeat(32);
  const SHA = '0123456789abcdef'.repeat(4);
  const file = (o: Partial<FileView> = {}): FileView => ({ name: 'report.pdf', size: 2048, sha256: SHA, state: 'none', have: 0, error: null, publish: null, ...o });
  const withFile = (f: FileView, fp = 'b', body = ''): Message => ({ id: 'm'.repeat(32), seq: 1, ts: T0, body, sender: { fp: fp.repeat(64), name: 'bob' }, file: f });
  const card = (f: FileView, fp?: string, onChange = () => {}) => render(<MessageList messages={[withFile(f, fp)]} selfFp={SELF} inboxId={INBOX} onChange={onChange} now={T0} />);
  const base = `api/inboxes/${INBOX}/messages/${'m'.repeat(32)}/file`;
  function stubFetch() {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { urls.push(url); return new Response(JSON.stringify({ state: 'queued', have: 0, error: null }), { status: 200 }); }));
    return urls;
  }

  // Invariant: a file card names the file as literal text, with its size and a short sha256, whoever sent it.
  it('a file card shows the name as text, the size and a short sha256', () => {
    const { container } = card(file({ name: '<img src=x onerror=alert(1)>.pdf' }));
    const region = screen.getByRole('group', { name: 'File <img src=x onerror=alert(1)>.pdf' });
    expect(region.textContent).toContain('<img src=x onerror=alert(1)>.pdf');
    expect(region.textContent).toContain('2.0 KiB');
    expect(region.textContent).toContain(SHA.slice(0, 12));
    expect(container.querySelectorAll('img')).toHaveLength(0);
  });

  // Invariant (none): a file not requested offers Fetch, which asks for it and reloads.
  it('none: Fetch requests the file', async () => {
    const urls = stubFetch();
    const onChange = vi.fn();
    card(file(), 'b', onChange);
    fireEvent.click(screen.getByRole('button', { name: 'Fetch report.pdf' }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(urls).toEqual([`${base}/fetch`]);
  });

  // Invariant (queued, fetching): a running fetch shows its progress and can be cancelled (its copy deleted).
  it('queued and fetching: a progressbar and Cancel', async () => {
    const urls = stubFetch();
    for (const state of ['queued', 'fetching'] as const) {
      const { unmount } = card(file({ state, have: 512 }));
      const bar = screen.getByRole('progressbar', { name: 'Fetching report.pdf' });
      expect([bar.getAttribute('value'), bar.getAttribute('max')]).toEqual(['512', '2048']);
      unmount();
    }
    card(file({ state: 'fetching', have: 512 }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel fetch of report.pdf' }));
    await waitFor(() => expect(urls).toEqual([`${base}/delete`]));
  });

  // Invariant (waiting): a fetch waiting for its sender says so and offers nothing to press.
  it('waiting: Waiting for sender', () => {
    card(file({ state: 'waiting', have: 100 }));
    expect(screen.getByText('Waiting for sender')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Fetch/ })).toBeNull();
  });

  // Invariant (unavailable, failed): the reason is shown and Fetch again asks anew.
  it('unavailable and failed: the error and Fetch again', async () => {
    const urls = stubFetch();
    const { unmount } = card(file({ state: 'unavailable', error: 'FILE_ABSENT' }));
    expect(screen.getByRole('group', { name: 'File report.pdf' }).textContent).toContain('FILE_ABSENT');
    unmount();
    card(file({ state: 'failed', error: 'FILE_MISMATCH' }));
    expect(screen.getByRole('group', { name: 'File report.pdf' }).textContent).toContain('FILE_MISMATCH');
    fireEvent.click(screen.getByRole('button', { name: 'Fetch report.pdf again' }));
    await waitFor(() => expect(urls).toEqual([`${base}/fetch`]));
  });

  // Invariant (held): a held file downloads from its relative URL as a download whose name the server's
  // Content-Disposition gives (a valueless download attribute), and can be deleted after a confirmation.
  it('held: Download and Delete', async () => {
    const urls = stubFetch();
    card(file({ state: 'held', have: 2048 }));
    const link = screen.getByRole('link', { name: 'Download report.pdf' });
    expect([link.getAttribute('href'), link.getAttribute('download')]).toEqual([base, '']);
    fireEvent.click(screen.getByRole('button', { name: 'Delete file' }));
    expect(urls).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(urls).toEqual([`${base}/delete`]));
  });

  // Invariant (own): this install's file reads Sent, shows the share's copy progress while it is published, and its
  // Delete (which withdraws it) asks first; it is never fetched.
  it('own: Sent, publish progress, Delete', async () => {
    const urls = stubFetch();
    const { unmount } = card(file({ state: 'held', have: 2048, publish: { have: 1024, size: 2048, error: 'SHARE_UNAVAILABLE' } }), 'a');
    const group = screen.getByRole('group', { name: 'File report.pdf' });
    expect(group.textContent).toContain('Sent');
    const bar = screen.getByRole('progressbar', { name: 'Publishing report.pdf' });
    expect(bar.getAttribute('value')).toBe('1024');
    expect(group.textContent).toContain('SHARE_UNAVAILABLE');
    expect(screen.queryByRole('button', { name: /Fetch/ })).toBeNull();
    unmount();
    card(file({ state: 'held', have: 2048 }), 'a');
    expect(screen.queryByRole('progressbar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete file' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(urls).toEqual([`${base}/delete`]));
  });

  // Invariant: a refused file action shows its code on the card.
  it('a refused file action shows its code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'no', code: 'MESSAGE_UNKNOWN' }), { status: 404 })));
    card(file());
    fireEvent.click(screen.getByRole('button', { name: 'Fetch report.pdf' }));
    expect((await screen.findByRole('alert')).textContent).toContain('MESSAGE_UNKNOWN');
  });
});
