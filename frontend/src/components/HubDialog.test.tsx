import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HUB } from '../hubFacts';
import { HubDialog } from './HubDialog';

const open = (taken: number[] = [], announced = false) => render(<HubDialog taken={taken} announced={announced} onClose={() => {}} />);
// Every command the dialog offers, as its Copy button names it.
const copies = () => screen.getAllByRole('button', { name: /^Copy / });
const commands = () => copies().map((b) => b.getAttribute('aria-label')!.slice('Copy '.length));
const choose = (name: string) => fireEvent.click(screen.getByRole('radio', { name }));
const download = () => screen.getByRole('link', { name: /^Download / });
const text = () => screen.getByRole('dialog').textContent ?? '';
const runCommands = () => commands().filter((c) => c.includes(HUB.files.node) || c.includes(`python3 ${HUB.files.python}`));

afterEach(() => vi.restoreAllMocks());

describe('HubDialog', () => {
  // Invariant: the chosen runtime decides the download, the requirements shown and the commands.
  it('choosing Python swaps the download, requirements and commands', () => {
    open();
    expect(within(screen.getByRole('group', { name: 'The machine that runs it has' })).getAllByRole('radio')).toHaveLength(2);
    expect(download().getAttribute('href')).toBe(`assets/${HUB.files.node}`);
    expect(download().getAttribute('download')).toBe(HUB.files.node);
    expect(text()).toContain(`Node ${HUB.node} or newer`);
    expect(commands()).toContain(`node ${HUB.files.node}`);
    choose('Python');
    expect(download().getAttribute('href')).toBe(`assets/${HUB.files.python}`);
    expect(download().getAttribute('download')).toBe(HUB.files.python);
    expect(text()).toContain(`Python ${HUB.python} or newer`);
    expect(text()).toContain(`version ${HUB.cryptography} or newer`);
    expect(text()).not.toContain(`Node ${HUB.node} or newer`);
    expect(commands()).toContain(`hub-venv/bin/python3 -m pip install 'cryptography>=${HUB.cryptography}'`);
    expect(commands()).toContain(`hub-venv/bin/python3 ${HUB.files.python}`);
    expect(commands().filter((c) => c.includes(HUB.files.node))).toEqual([]);
  });

  // Invariant: what Copy puts on the clipboard is exactly the command shown beside it.
  it('every Copy writes exactly the text shown', async () => {
    const writeText = vi.fn(async (_: string) => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    open();
    choose('Python');
    const buttons = copies();
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) fireEvent.click(button);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(buttons.length));
    buttons.forEach((button, i) => {
      const shown = button.parentElement!.querySelector('code')!.textContent;
      expect(writeText.mock.calls[i][0]).toBe(shown);
      expect(button.getAttribute('aria-label')).toBe(`Copy ${shown}`);
    });
  });

  // Invariant: with the hub's default port free, no command names a port flag.
  it('with the default port free, no run command passes --port', () => {
    open();
    expect(runCommands().filter((c) => c.includes('--port'))).toEqual([]);
    expect(commands()).toContain(`127.0.0.1:${HUB.port}`);
  });

  // Invariant: a listener on the hub's default port moves the hub's port in every command and address.
  it('a taken default port is replaced in every command and address', () => {
    open([HUB.port]);
    const port = HUB.port + 1;
    for (const kind of ['Node', 'Python']) {
      choose(kind);
      expect(runCommands().length).toBeGreaterThan(0);
      for (const c of runCommands()) expect(c.endsWith(` --port ${port}`), c).toBe(true);
      expect(commands()).toContain(`127.0.0.1:${port}`);
      expect(commands()).toContain(`cloudflared tunnel --url http://127.0.0.1:${port}`);
      expect(commands()).toContain(`tailscale funnel ${port}`);
      expect(text()).toContain(`followed by :${port}`);
      expect(text()).not.toContain(String(HUB.port));
    }
  });

  // Invariant: the announce step is asked of this install only while it has not announced; the others' is always named.
  it('asks for Announce under Identity, of this install only until it has announced', () => {
    const step = () => screen.getByRole('note', { name: 'Announce step' }).textContent ?? '';
    const { unmount } = open([], false);
    expect(step()).toMatch(/every install.*Identity.*Save name.*Announce/);
    unmount();
    open([], true);
    expect(step()).toMatch(/every other install.*Identity.*Save name.*Announce/);
    expect(step()).not.toMatch(/every install/);
  });

  // Invariant: without a clipboard API, the command shown is what gets selected and copied.
  it('without a clipboard, Copy selects the command and copies the selection', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const copied: string[] = [];
    document.execCommand = vi.fn(() => { copied.push(String(window.getSelection())); return true; });
    open();
    const command = `node ${HUB.files.node}`;
    fireEvent.click(screen.getByRole('button', { name: `Copy ${command}` }));
    expect((await screen.findByRole('status')).textContent).toBe('Copied.');
    expect(copied).toEqual([command]);
  });

  // Invariant: the dialog says what trusting a hub means.
  it('says the hub can read everything it relays', () => {
    open();
    expect(text()).toContain('can read everything it relays');
  });
});
