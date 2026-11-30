import { api, fileUrl } from '../api';
import { formatBytes } from '../format';
import type { FileView } from '../types';
import { useAction } from '../useAction';
import { ConfirmButton } from './ConfirmButton';

// A message's file: its name (React text, whoever chose it), size and short sha256, and what this install holds of
// it (docs/protocol.md → File states). Someone else's file is fetched on request; a held one downloads from its
// relative URL or is deleted here. This install's own file reads Sent, with the share's copy progress while it is
// published; deleting it also withdraws it from members who have not fetched it. Progress comes from the inbox's poll.
export function FileCard({ inboxId, msgId, file, own, onChange }: { inboxId: string; msgId: string; file: FileView; own: boolean; onChange: () => void }) {
  const { busy, error, run } = useAction(onChange);
  const fetchIt = () => void run(() => api.fetchFile(inboxId, msgId));
  const removeIt = () => void run(() => api.removeFile(inboxId, msgId));
  const del = <ConfirmButton label="Delete file" confirmLabel="Confirm delete" disabled={busy} onConfirm={removeIt} />;

  let status;
  if (own) {
    const p = file.publish;
    status = (
      <>
        <span>Sent</span>
        {p && <progress aria-label={`Publishing ${file.name}`} value={p.have} max={p.size || 1} />}
        {p && <span className="muted">Publishing to the share{p.error ? ` (${p.error})` : ''}</span>}
        {file.state === 'held' ? <>{del}<span className="muted">Deleting also withdraws it from members who have not fetched it.</span></> : <span className="muted">Deleted here</span>}
      </>
    );
  } else if (file.state === 'none') {
    status = <button type="button" aria-label={`Fetch ${file.name}`} disabled={busy} onClick={fetchIt}>Fetch</button>;
  } else if (file.state === 'queued' || file.state === 'fetching') {
    status = (
      <>
        <progress aria-label={`Fetching ${file.name}`} value={file.have} max={file.size || 1} />
        <span className="muted">{formatBytes(file.have)} of {formatBytes(file.size)}</span>
        <button type="button" data-variant="ghost" aria-label={`Cancel fetch of ${file.name}`} disabled={busy} onClick={removeIt}>Cancel</button>
      </>
    );
  } else if (file.state === 'waiting') {
    status = <span className="muted">Waiting for sender</span>;
  } else if (file.state === 'unavailable' || file.state === 'failed') {
    status = (
      <>
        <span className="error">{file.state === 'unavailable' ? 'Not available from the sender' : 'Fetch failed'}{file.error ? ` (${file.error})` : ''}</span>
        <button type="button" aria-label={`Fetch ${file.name} again`} disabled={busy} onClick={fetchIt}>Fetch again</button>
      </>
    );
  } else {
    status = (
      <>
        <a href={fileUrl(inboxId, msgId)} download={file.name} aria-label={`Download ${file.name}`}>Download</a>
        {del}
      </>
    );
  }

  return (
    <div role="group" aria-label={`File ${file.name}`} className="file-card">
      <div className="file-head">
        <span className="file-name">{file.name}</span>
        <span className="muted">{formatBytes(file.size)} · sha256 {file.sha256.slice(0, 12)}</span>
      </div>
      <div className="row file-status">{status}</div>
      {error && <p role="alert" className="error">{error}</p>}
    </div>
  );
}
