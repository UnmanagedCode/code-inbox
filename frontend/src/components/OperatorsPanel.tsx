import { useCallback, useState } from 'react';
import { api, describe } from '../api';
import type { OperatorView, Session, State } from '../types';
import { when } from '../format';
import { useAction } from '../useAction';
import { usePoll } from '../usePoll';
import { ConfirmButton } from './ConfirmButton';
import { inboxLabel } from './InboxList';
import { Panel } from './Panel';

const SESSIONS_POLL_MS = 10_000;

// Where an operator's conductor is, as cc reports it.
// `known`: cc's session list has loaded and its last poll succeeded; without it the row cannot say whether the conductor runs.
function conductorText(op: OperatorView, session: Session | undefined, known: boolean): string {
  if (!op.sessionId) return 'no conductor yet: one starts with the next mail';
  if (!known) return 'checking…';
  if (session?.live) return `${session.displayStatus ?? session.status ?? 'running'} (${op.sessionId.slice(0, 8)})`;
  return 'not running: a new one starts with the next mail';
}

function EditForm({ op, busy, run, done }: { op: OperatorView; busy: boolean; run: (fn: () => Promise<unknown>) => Promise<void>; done: () => void }) {
  const [name, setName] = useState(op.name);
  const [startPrompt, setStartPrompt] = useState(op.startPrompt);
  return (
    <form onSubmit={(e) => { e.preventDefault(); void run(async () => { await api.updateOperator(op.id, name, startPrompt); done(); }); }}>
      <label className="stack"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label className="stack"><span>Start prompt</span><textarea rows={4} value={startPrompt} onChange={(e) => setStartPrompt(e.target.value)} /></label>
      <div className="row">
        <button type="submit" disabled={busy || !name.trim()}>Save</button>
        <button type="button" data-variant="ghost" onClick={done}>Cancel</button>
      </div>
    </form>
  );
}

// Operators are named conductor roles with a start prompt; each inbox routes to one (or to the default).
export function OperatorsPanel({ state, refresh }: { state: State; refresh: () => void }) {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [autoStart, setAutoStart] = useState<boolean | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [startPrompt, setStartPrompt] = useState('');
  const load = useCallback(() => {
    api.sessions().then((r) => { setSessions(r.sessions); setAutoStart(r.autoStart); setListError(null); }, (e) => setListError(describe(e)));
  }, []);
  usePoll(load, SESSIONS_POLL_MS, []);
  const { busy, error, run } = useAction(() => { refresh(); load(); });
  const { notify, inboxes, identity } = state;
  const operatorId = (value: string) => (value === '' ? null : value);
  return (
    <Panel title="Operators">
      <dl className="facts">
        <dt>Auto-start</dt><dd>{autoStart === null ? 'unknown' : autoStart ? 'on' : 'off'}{notify.autoStart && !notify.autoStart.ok ? ` (enabling failed: ${notify.autoStart.code}: ${notify.autoStart.error})` : ''}</dd>
        <dt>Default operator</dt>
        <dd>
          <select aria-label="Default operator" disabled={busy} value={notify.defaultOperator ?? ''} onChange={(e) => void run(() => api.setDefaultOperator(operatorId(e.target.value)))}>
            <option value="">None</option>
            {notify.operators.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </dd>
      </dl>
      {listError && <p role="alert" className="error">{listError}</p>}
      {notify.operators.length === 0 ? <p className="muted">No operator yet: add one below.</p> : (
        <ul className="list">
          {notify.operators.map((o) => (
            <li key={o.id}>
              {editing === o.id ? <EditForm op={o} busy={busy} run={run} done={() => setEditing(null)} /> : (
                <>
                  <div className="row">
                    <strong className="grow">{o.name}</strong>
                    <button type="button" data-variant="ghost" disabled={busy} onClick={() => setEditing(o.id)}>Edit</button>
                    <ConfirmButton label="Delete" confirmLabel="Delete operator" disabled={busy} onConfirm={() => void run(() => api.deleteOperator(o.id))} />
                  </div>
                  <dl className="facts">
                    <dt>Conductor</dt><dd>{conductorText(o, sessions?.find((s) => s.operatorId === o.id), sessions !== null && listError === null)}</dd>
                    <dt>Owed</dt><dd>{o.owed} message(s) not yet announced</dd>
                    <dt>Last delivery</dt><dd>{o.lastDelivery ? `${when(o.lastDelivery.at)}: ${o.lastDelivery.count} message(s)` : '—'}</dd>
                    {o.lastError && <><dt>Waiting</dt><dd>{o.lastError.reason}</dd></>}
                  </dl>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={(e) => { e.preventDefault(); void run(async () => { await api.createOperator(name, startPrompt); setName(''); setStartPrompt(''); }); }}>
        <label className="stack"><span>Operator name</span><input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="stack"><span>Operator start prompt</span><textarea rows={3} value={startPrompt} onChange={(e) => setStartPrompt(e.target.value)} /></label>
        <div className="row"><button type="submit" disabled={busy || !name.trim()}>Add operator</button></div>
      </form>
      <h3>Routing</h3>
      {inboxes.length === 0 ? <p className="muted">No inbox yet.</p> : (
        <ul className="list">
          {inboxes.map((b) => {
            const label = inboxLabel(b, identity.fp);
            return (
              <li key={b.id} className="row">
                <span className="grow">{label}</span>
                <select aria-label={`Operator for ${label}`} disabled={busy} value={notify.assignments[b.id] ?? ''} onChange={(e) => void run(() => api.assignInbox(b.id, operatorId(e.target.value)))}>
                  <option value="">(default)</option>
                  {notify.operators.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
              </li>
            );
          })}
        </ul>
      )}
      {notify.defaultOperator === null && <p className="muted">Mail in inboxes on (default) is not notified.</p>}
      {error && <p role="alert" className="error">{error}</p>}
    </Panel>
  );
}
