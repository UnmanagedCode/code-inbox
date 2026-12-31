import { useState } from 'react';

// Copy `text` to the clipboard and say how it went. `label` names the button where "Copy" alone would not tell it from
// its neighbours.
export function CopyButton({ text, label, disabled }: { text: string; label?: string; disabled?: boolean }) {
  const [outcome, setOutcome] = useState<string | null>(null);
  const copy = async () => {
    try {
      // Outside a secure context there is no navigator.clipboard: that throws here too.
      await navigator.clipboard.writeText(text);
      setOutcome('Copied.');
    } catch {
      setOutcome('Copying failed: select the text and copy it by hand.');
    }
  };
  return (
    <>
      <button type="button" aria-label={label} disabled={disabled} onClick={() => void copy()}>Copy</button>
      {outcome && <span role="status" className="muted">{outcome}</span>}
    </>
  );
}
