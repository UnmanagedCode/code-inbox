import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OperatorsPanel } from './OperatorsPanel';
import type { Inbox, NotifyView, OperatorView, State } from '../types';

const op = (id: string, name: string, extra: Partial<OperatorView> = {}): OperatorView => ({ id, name, startPrompt: `prompt of ${name}`, sessionId: null, step: null, owed: 0, lastDelivery: null, lastError: null, ...extra });
const PEER = 'c'.repeat(64);
const inbox: Inbox = { id: 'i'.repeat(32), kind: 'personal', name: 'bob', owner: null, members: [{ fp: 'a'.repeat(64), name: 'Ann' }, { fp: PEER, name: 'bob' }], unread: 0 };
const stateWith = (notify: Partial<NotifyView> = {}) => ({
  identity: { fp: 'a'.repeat(64) },
  inboxes: [inbox],
  notify: { operators: [], assignments: {}, defaultOperator: null, autoStart: null, ...notify },
}) as unknown as State;

// Records every non-GET call; `refusal` answers the next one with a coded refusal.
function stubFetch(refusal?: { status: number; code: string; error: string }) {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === 'GET') return new Response(JSON.stringify({ sessions: [], autoStart: true }), { status: 200 });
    calls.push({ url, body: JSON.parse(String(init.body)) });
    if (refusal) return new Response(JSON.stringify({ code: refusal.code, error: refusal.error }), { status: refusal.status });
    return new Response(JSON.stringify({}), { status: 200 });
  }));
  return calls;
}

afterEach(() => vi.restoreAllMocks());

describe('OperatorsPanel', () => {
  // Invariant: the page's contract with the routes: add, edit and delete post the relative operator routes with
  // the entered fields.
  it('Add operator, Edit → Save and Delete → Delete operator post the operator routes', async () => {
    const calls = stubFetch();
    const refresh = vi.fn();
    render(<OperatorsPanel state={stateWith({ operators: [op('o1', 'triage')] })} refresh={refresh} />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Operator name' }), { target: { value: 'review' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Operator start prompt' }), { target: { value: 'Review mail.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add operator' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'triage2' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Start prompt' }), { target: { value: 'New prompt.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(calls.length).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: 'Delete operator' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(3));
    expect(calls).toEqual([
      { url: 'api/operators', body: { name: 'review', startPrompt: 'Review mail.' } },
      { url: 'api/operators/o1/update', body: { name: 'triage2', startPrompt: 'New prompt.' } },
      { url: 'api/operators/o1/delete', body: {} },
    ]);
  });

  // Invariant: a coded refusal is visible to the human as "CODE: message".
  it('a refused delete shows its code and message as an alert', async () => {
    stubFetch({ status: 409, code: 'OPERATOR_IN_USE', error: 'operator is in use by the default' });
    render(<OperatorsPanel state={stateWith({ operators: [op('o1', 'triage')] })} refresh={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete operator' }));
    expect((await screen.findByRole('alert')).textContent).toBe('OPERATOR_IN_USE: operator is in use by the default');
  });

  // Invariant: the selects post the routing: the default (None → null) and an inbox ((default) → null).
  it('the default select and an inbox select post their operator, or null', async () => {
    const calls = stubFetch();
    const refresh = vi.fn();
    const notify = { operators: [op('o1', 'triage')], assignments: { [inbox.id]: 'o1' }, defaultOperator: 'o1' };
    render(<OperatorsPanel state={stateWith(notify)} refresh={refresh} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Default operator' }), { target: { value: '' } });
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole('combobox', { name: 'Operator for bob' }), { target: { value: '' } });
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    fireEvent.change(screen.getByRole('combobox', { name: 'Operator for bob' }), { target: { value: 'o1' } });
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(3));
    fireEvent.change(screen.getByRole('combobox', { name: 'Default operator' }), { target: { value: 'o1' } });
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(4));
    expect(calls).toEqual([
      { url: 'api/default-operator', body: { operatorId: null } },
      { url: `api/inboxes/${inbox.id}/operator`, body: { operatorId: null } },
      { url: `api/inboxes/${inbox.id}/operator`, body: { operatorId: 'o1' } },
      { url: 'api/default-operator', body: { operatorId: 'o1' } },
    ]);
  });

  // Invariant: a shared inbox routes like a personal one: its select posts the operator for that inbox.
  it('the Routing select of a shared inbox posts its operator', async () => {
    const calls = stubFetch();
    const refresh = vi.fn();
    const shared: Inbox = { id: 's'.repeat(32), kind: 'shared', name: 'team', owner: null, members: [], unread: 0 };
    const state = { ...stateWith({ operators: [op('o1', 'triage')] }), inboxes: [inbox, shared] } as unknown as State;
    render(<OperatorsPanel state={state} refresh={refresh} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Operator for team' }), { target: { value: 'o1' } });
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(calls).toEqual([{ url: `api/inboxes/${shared.id}/operator`, body: { operatorId: 'o1' } }]);
  });

  // Invariant: while cc's session list is unavailable the page does not claim a remembered conductor is not running.
  it('says "checking…", not "not running", while the session list is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'down', code: 'CONDUCTOR_UNAVAILABLE' }), { status: 503 })));
    render(<OperatorsPanel state={stateWith({ operators: [op('o1', 'triage', { sessionId: 'N1xxxxxxxx' })] })} refresh={vi.fn()} />);
    await screen.findByRole('alert');
    expect(screen.getByText('checking…')).toBeTruthy();
    expect(screen.queryByText(/not running/)).toBeNull();
  });

  // Invariant: with no default, the page says unassigned inboxes are not notified.
  it('says mail on (default) is not notified while the default is None', () => {
    stubFetch();
    const { unmount } = render(<OperatorsPanel state={stateWith()} refresh={vi.fn()} />);
    expect(screen.getByText('Mail in inboxes on (default) is not notified.')).toBeTruthy();
    unmount();
    render(<OperatorsPanel state={stateWith({ operators: [op('o1', 'triage')], defaultOperator: 'o1' })} refresh={vi.fn()} />);
    expect(screen.queryByText('Mail in inboxes on (default) is not notified.')).toBeNull();
  });

  // Invariant: an operator's name and start prompt are only ever text: markup in them never becomes an element.
  it('renders an operator named with markup as literal text', () => {
    stubFetch();
    const markup = '<img src=x onerror=alert(1)>';
    const { container } = render(<OperatorsPanel state={stateWith({ operators: [op('o1', markup)], defaultOperator: 'o1' })} refresh={vi.fn()} />);
    expect(screen.getAllByText(markup).length).toBeGreaterThan(0);
    expect(container.querySelector('img')).toBeNull();
  });
});
