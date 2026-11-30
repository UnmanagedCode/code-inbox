import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ApiError, api, describe, uploadFile } from '../api';
import { formatBytes } from '../format';

// Unsent text per inbox, kept while the page stays open.
const drafts = new Map<string, string>();

const coarsePointer = () => window.matchMedia('(pointer: coarse)').matches;

// Sends through the same engine path as the agents' send_message. A refusal keeps the typed text and shows its
// code; a success clears it and tells the parent to reload the list. Enter sends, Shift+Enter is a newline; on a
// touch device Enter is a newline and Ctrl/⌘+Enter sends. Attach file uploads one file as its own file message (any
// typed text goes first, as its own message), with a progressbar and Cancel while it uploads.
export function ComposeBox({ inboxId, onSent }: { inboxId: string; onSent: () => void }) {
  const [text, setText] = useState(() => drafts.get(inboxId) ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [upload, setUpload] = useState<{ name: string; loaded: number; total: number; abort: () => void } | null>(null);
  // From the start of an attach (its text send included) until its upload settles: Send and Attach wait, one at a time.
  const [attaching, setAttaching] = useState(false);
  const attachingNow = useRef(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const blank = text.trim() === '';

  useEffect(() => { if (!coarsePointer()) area.current?.focus(); }, []);
  // Grow with the content; the CSS max-height caps it and the textarea scrolls beyond.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [text]);

  async function send() {
    if (blank || busy || attachingNow.current) return;
    setBusy(true);
    try {
      await api.send(inboxId, text);
      drafts.delete(inboxId);
      setText('');
      setError(null);
      onSent();
      area.current?.focus();
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  }

  async function attach(file: File) {
    if (busy || attachingNow.current) return;
    attachingNow.current = true;
    setAttaching(true);
    setError(null);
    try {
      if (!blank) {
        try {
          await api.send(inboxId, text);
          drafts.delete(inboxId);
          setText('');
          onSent();
        } catch (e) {
          setError(describe(e));
          return;
        }
      }
      const up = uploadFile(inboxId, file, file.name, (loaded, total) => setUpload((u) => u && { ...u, loaded, total }));
      setUpload({ name: file.name, loaded: 0, total: file.size, abort: up.abort });
      try {
        await up.done;
        onSent();
      } catch (e) {
        if (!(e instanceof ApiError && e.code === 'CANCELLED')) setError(describe(e));
      } finally {
        setUpload(null);
      }
    } finally {
      attachingNow.current = false;
      setAttaching(false);
    }
  }

  return (
    <form className="compose" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      {error && <p role="alert" className="error">{error}</p>}
      {upload && (
        <div className="upload">
          <div className="row">
            <progress aria-label={`Uploading ${upload.name}`} value={upload.loaded} max={upload.total || 1} />
            <span className="muted">{formatBytes(upload.loaded)} of {formatBytes(upload.total)}</span>
            <button type="button" data-variant="ghost" aria-label="Cancel upload" onClick={upload.abort}>Cancel</button>
          </div>
          <p className="muted">An upload through this page must finish within cc's request time limit; agents send large files by path.</p>
        </div>
      )}
      <div className="compose-row">
        <div className="compose-field">
          <textarea ref={area} aria-label="Message" aria-describedby={hintId} placeholder="Write a message" rows={1} value={text}
            onChange={(e) => { setText(e.target.value); drafts.set(inboxId, e.target.value); }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
              if (e.ctrlKey || e.metaKey || (!e.shiftKey && !e.altKey && !coarsePointer())) { e.preventDefault(); void send(); }
            }} />
        </div>
        <input ref={picker} type="file" hidden aria-label="File to attach"
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void attach(f); }} />
        <button type="button" disabled={busy || attaching} onClick={() => picker.current?.click()}>Attach file</button>
        <button type="submit" data-variant="primary" disabled={busy || blank || attaching}>{busy ? 'Sending…' : 'Send'}</button>
      </div>
      <p id={hintId} className="muted compose-hint">Enter to send · Shift+Enter for a new line</p>
    </form>
  );
}
