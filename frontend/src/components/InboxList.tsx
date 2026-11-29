import { api } from '../api';
import type { Inbox, OperatorView } from '../types';
import { short } from '../format';
import { useAction } from '../useAction';
import { Panel } from './Panel';

// A personal inbox is named after the other party; while that party's name is not shown, by its fingerprint.
export const inboxLabel = (b: Inbox, selfFp: string) => b.name ?? `[${short(b.members.find((m) => m.fp !== selfFp)?.fp ?? b.id)}]`;

type Props = {
  inboxes: Inbox[];
  selfFp: string;
  open: (id: string) => void;
  operators: OperatorView[];
  assignments: Record<string, string>;
  defaultOperator: string | null;
  refresh: () => void;
};

// Each row shows where its inbox's mail goes: the select is offered once an operator exists.
export function InboxList({ inboxes, selfFp, open, operators, assignments, defaultOperator, refresh }: Props) {
  const { busy, error, run } = useAction(refresh);
  const defaultName = operators.find((o) => o.id === defaultOperator)?.name ?? 'none';
  return (
    <Panel title="Inboxes">
      {inboxes.length === 0 ? <p className="muted">No inbox yet: accept an invite, invite someone, or create a shared inbox.</p> : (
        <ul className="list">
          {inboxes.map((b) => (
            <li key={b.id} className="row inbox-row">
              <button type="button" data-variant="ghost" className="grow left" onClick={() => open(b.id)}>
                <span><strong>{inboxLabel(b, selfFp)}</strong> <span className="muted">{b.kind}, {b.members.length} members</span></span>
              </button>
              {b.unread > 0 && <span className="badge" aria-label={`${b.unread} unread`}>{b.unread}</span>}
              {operators.length > 0 && (
                <select
                  className="operator-select"
                  aria-label={`Operator for ${inboxLabel(b, selfFp)}`}
                  disabled={busy}
                  value={assignments[b.id] ?? ''}
                  onChange={(e) => void run(() => api.assignInbox(b.id, e.target.value === '' ? null : e.target.value))}
                >
                  <option value="">(default: {defaultName})</option>
                  {operators.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="error">{error}</p>}
    </Panel>
  );
}
