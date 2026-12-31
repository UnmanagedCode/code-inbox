import { useEffect, useId, useRef, useState } from 'react';
import { hubFileUrl } from '../api';
import { HUB } from '../hubFacts';
import { CopyButton } from './CopyButton';

type Runtime = 'node' | 'python';

// The hub command, with the venv's own python3 so each command works pasted alone in a new terminal.
const RUN: Record<Runtime, string> = { node: `node ${HUB.files.node}`, python: `hub-venv/bin/python3 ${HUB.files.python}` };

function Command({ text }: { text: string }) {
  const shown = useRef<HTMLElement>(null);
  return (
    <div className="command">
      <code ref={shown} className="mono">{text}</code>
      <CopyButton text={text} shown={shown} label={`Copy ${text}`} />
    </div>
  );
}

// How to get a hub, run it and connect to it. A native modal <dialog>: it traps focus, closes on Esc and gives focus
// back. `taken` are ports this install already listens on, which the hub is kept off; `announced` is whether this install
// has pressed Announce (an install is listed in others' Directory only once it has).
export function HubDialog({ taken, announced, onClose }: { taken: number[]; announced: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [runtime, setRuntime] = useState<Runtime>('node');
  useEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
  }, []);
  let port = HUB.port;
  while (taken.includes(port)) port += 1;
  const run = (flags = '') => `${RUN[runtime]}${flags}${port === HUB.port ? '' : ` --port ${port}`}`;
  return (
    <dialog ref={ref} className="hub-dialog" aria-labelledby={title} onClose={onClose}>
      <header className="hub-head">
        <h2 id={title}>Run a hub</h2>
        <button type="button" onClick={() => ref.current?.close()}>Close</button>
      </header>
      <div className="hub-body">
        <p>A hub is a small program that passes messages between installs that can&apos;t reach each other directly, for example behind two home routers. Run one on any machine you can all reach; it doesn&apos;t need a copy of code-inbox. If one of you can already connect to the other, you don&apos;t need a hub.</p>

        <h3>Get it</h3>
        <fieldset>
          <legend>The machine that runs it has</legend>
          <label className="check"><input type="radio" name="hub-runtime" checked={runtime === 'node'} onChange={() => setRuntime('node')} /> Node</label>
          <label className="check"><input type="radio" name="hub-runtime" checked={runtime === 'python'} onChange={() => setRuntime('python')} /> Python</label>
        </fieldset>
        <p>
          {runtime === 'node'
            ? `Needs Node ${HUB.node} or newer, and nothing else.`
            : `Needs Linux or macOS, Python ${HUB.python} or newer, and the cryptography package, version ${HUB.cryptography} or newer.`}
        </p>
        <p><a href={hubFileUrl(runtime)} download={HUB.files[runtime]}>Download {HUB.files[runtime]}</a></p>
        {runtime === 'python' && (
          <>
            <p>Then open a terminal in the folder you saved it to, and install cryptography in a virtual environment there:</p>
            <Command text="python3 -m venv hub-venv" />
            <Command text={`hub-venv/bin/python3 -m pip install 'cryptography>=${HUB.cryptography}'`} />
            <p>If you already have a virtual environment, use its python3 in these commands instead.</p>
          </>
        )}
        <p className="muted">Both downloads do the same. If you have an older copy, replace it, so the file keeps this name.</p>

        <h3>Run it</h3>
        <p>In a terminal, in the folder you saved it to. The hub runs until you press Ctrl+C.</p>
        <h4>All installs on this one machine</h4>
        <Command key={run()} text={run()} />
        <h4>Installs on the same network</h4>
        <Command key={run(' --host 0.0.0.0')} text={run(' --host 0.0.0.0')} />
        <p>This opens the port to everyone on that network, and the traffic is not encrypted.</p>
        <h4>Installs anywhere, through a tunnel</h4>
        <Command key={run(' --proto ws')} text={run(' --proto ws')} />
        <p>Then, in a second terminal, one of these. The hub itself stays closed to the network.</p>
        <p>cloudflared:</p>
        <Command text={`cloudflared tunnel --url http://127.0.0.1:${port}`} />
        <p>Tailscale Funnel:</p>
        <Command text={`tailscale funnel ${port}`} />

        <h3>Connect to it</h3>
        <p>On every install, add the hub&apos;s address under &quot;Connect to&quot;:</p>
        <ul>
          <li>One machine: <Command text={`127.0.0.1:${port}`} />Only one install on it can accept direct connections on the default port, so on the others untick &quot;Accept direct connections&quot; before pressing Add.</li>
          <li>Same network: the IP address of the machine running the hub, followed by <code className="mono">:{port}</code>.</li>
          <li>Tunnel: the https:// address the tunnel shows, with https changed to wss. A cloudflared address made this way changes every time you start it.</li>
        </ul>
        <p role="note" aria-label="Announce step">
          {announced
            ? 'Then, on every other install, under Identity, type a Name, press Save name, then Announce, or it won\'t show in your Directory.'
            : 'Then, on every install, under Identity, type a Name, press Save name, then Announce, or the others\' Directory won\'t list it.'}
        </p>

        <h3>Limits</h3>
        <ul>
          <li>A hub can read everything it relays and sees who talks to whom. It can&apos;t forge a message. Run it on a machine you all trust.</li>
          <li>Anyone who has the address can join, and everyone on it sees the other installs&apos; names and when they are online.</li>
          <li>The hub stores nothing. Messages written while it is off are sent when it is back.</li>
          <li>The hub and every install must speak the same version. If a connection shows CONNECTION_PROTOCOL after an update, download the file again.</li>
        </ul>
      </div>
    </dialog>
  );
}
