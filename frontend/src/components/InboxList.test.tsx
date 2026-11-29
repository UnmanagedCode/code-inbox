import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { InboxList } from './InboxList';
import type { Inbox, OperatorView } from '../types';

const op = (id: string, name: string): OperatorView => ({ id, name, startPrompt: '', sessionId: null, step: null, owed: 0, lastDelivery: null, lastError: null });
const SELF = 'a'.repeat(64);
const personal: Inbox = { id: 'i'.repeat(32), kind: 'personal', name: 'bob', owner: null, members: [{ fp: SELF, name: 'Ann' }, { fp: 'c'.repeat(64), name: 'bob' }], unread: 2 };
const shared: Inbox = { id: 's'.repeat(32), kind: 'shared', name: 'team', owner: null, members: [], unread: 0 };

function stubFetch(refusal?: { status: number; code: string; error: string }) {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    if (refusal) return new Response(JSON.stringify({ code: refusal.code, error: refusal.error }), { status: refusal.status });
    return new Response(JSON.stringify({}), { status: 200 });
  }));
  return calls;
}

function setup(over: { operators?: OperatorView[]; assignments?: Record<string, string>; defaultOperator?: string | null } = {}) {
  const open = vi.fn();
  const refresh = vi.fn();
  const view = render(<InboxList inboxes={[personal, shared]} selfFp={SELF} open={open} operators={over.operators ?? [op('o1', 'triage')]} assignments={over.assignments ?? {}} defaultOperator={over.defaultOperator ?? null} refresh={refresh} />);
  return { open, refresh, ...view };
}

afterEach(() => vi.restoreAllMocks());

describe('InboxList operator select', () => {
  // Invariant: the select of a personal inbox posts its operator, or null for (default).
  it('posts the operator of a personal inbox, null for (default)', async () => {
    const calls = stubFetch();
    const { refresh } = setup({ assignments: { [personal.id]: 'o1' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Operator for bob' }), { target: { value: '' } });
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole('combobox', { name: 'Operator for bob' }), { target: { value: 'o1' } });
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    expect(calls).toEqual([
      { url: `api/inboxes/${personal.id}/operator`, body: { operatorId: null } },
      { url: `api/inboxes/${personal.id}/operator`, body: { operatorId: 'o1' } },
    ]);
  });

  // Invariant: a shared inbox routes like a personal one: its own select posts for that inbox.
  it('posts the operator of a shared inbox', async () => {
    const calls = stubFetch();
    const { refresh } = setup();
    fireEvent.change(screen.getByRole('combobox', { name: 'Operator for team' }), { target: { value: 'o1' } });
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(calls).toEqual([{ url: `api/inboxes/${shared.id}/operator`, body: { operatorId: 'o1' } }]);
  });

  // Invariant: changing the select never opens the inbox; the open button still does, and the unread badge stays.
  it('does not open the inbox when the select changes', async () => {
    stubFetch();
    const { open, refresh } = setup();
    const select = screen.getByRole('combobox', { name: 'Operator for bob' });
    expect(select.closest('button')).toBeNull();
    fireEvent.click(select);
    fireEvent.change(select, { target: { value: 'o1' } });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByLabelText('2 unread')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /bob/ }));
    expect(open).toHaveBeenCalledWith(personal.id);
  });

  // Invariant: each row's select shows that inbox's current assignment, (default) when it has none.
  it('shows the current assignment of each row', () => {
    setup({ operators: [op('o1', 'triage'), op('o2', 'night')], assignments: { [shared.id]: 'o2' } });
    expect((screen.getByRole('combobox', { name: 'Operator for team' }) as HTMLSelectElement).value).toBe('o2');
    expect((screen.getByRole('combobox', { name: 'Operator for bob' }) as HTMLSelectElement).value).toBe('');
  });

  // Invariant: with no operators there is nothing to choose, so no select renders.
  it('hides the select while no operator exists', () => {
    setup({ operators: [] });
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  // Invariant: the (default) option says where the default goes: the default operator's name, or none.
  it('words the (default) option after the default operator', () => {
    const { unmount } = setup({ defaultOperator: null });
    expect(screen.getAllByRole('option', { name: '(default: none)' })).toHaveLength(2);
    unmount();
    setup({ operators: [op('o1', 'triage'), op('o2', 'night')], defaultOperator: 'o2' });
    expect(screen.getAllByRole('option', { name: '(default: night)' })).toHaveLength(2);
    expect(screen.queryByRole('option', { name: '(default: none)' })).toBeNull();
  });

  // Invariant: a refusal shows as "CODE: message", as elsewhere on the page.
  it('shows a coded refusal', async () => {
    stubFetch({ status: 409, code: 'OPERATOR_UNKNOWN', error: 'no such operator' });
    setup();
    fireEvent.change(screen.getByRole('combobox', { name: 'Operator for bob' }), { target: { value: 'o1' } });
    expect((await screen.findByRole('alert')).textContent).toBe('OPERATOR_UNKNOWN: no such operator');
  });

  // Invariant: an operator's name is only ever text: markup in it never becomes an element.
  it('renders an operator named with markup as literal option text', () => {
    const markup = '<img src=x onerror=alert(1)>';
    const { container } = setup({ operators: [op('o1', markup)], defaultOperator: 'o1' });
    expect(screen.getAllByRole('option', { name: markup }).length).toBeGreaterThan(0);
    expect(container.querySelector('img')).toBeNull();
  });
});
