import { useState, type MouseEvent, type RefObject } from 'react';

// Selects all of `el`'s text, where the reader sees it: inside a modal dialog the rest of the page is inert, so a
// helper element in <body> could not be selected.
function select(el: HTMLElement) {
  if (el instanceof HTMLTextAreaElement) {
    el.focus();
    el.select();
    return;
  }
  const range = document.createRange();
  range.selectNodeContents(el);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
}

// Copy `text`, which `shown` displays, to the clipboard and say how it went. `label` names the button where "Copy"
// alone would not tell it from its neighbours.
export function CopyButton({ text, shown, label, disabled }: { text: string; shown: RefObject<HTMLElement | null>; label?: string; disabled?: boolean }) {
  const [outcome, setOutcome] = useState<string | null>(null);
  const copy = async ({ currentTarget: button }: MouseEvent<HTMLButtonElement>) => {
    let copied = true;
    try {
      // Outside a secure context (plain http off localhost) there is no navigator.clipboard: that throws here too.
      await navigator.clipboard.writeText(text);
    } catch {
      if (shown.current) select(shown.current);
      copied = !!shown.current && document.execCommand('copy');
      // A failure leaves the focus and the selection on the text, to be copied by hand.
      if (copied) button.focus();
    }
    setOutcome(copied ? 'Copied.' : 'Copying failed: the text is selected, copy it by hand.');
  };
  return (
    <>
      <button type="button" aria-label={label} disabled={disabled} onClick={(e) => void copy(e)}>Copy</button>
      {outcome && <span role="status" className="muted">{outcome}</span>}
    </>
  );
}
