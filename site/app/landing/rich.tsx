// The landing's inline typography: the product's name set as its wordmark (chat, then rig in the brand amber, in the
// mono face), and commands as code. The copy marks commands in plain strings as `command`; the name needs no mark.
// Within code the name stays plain, since there it is the command people type. Headings take one colour, as Alloy
// sets them.
import { Fragment, type ReactNode } from 'react';

/** The name as the wordmark, so a sentence that names it reads as the brand, not as a lowercase word. */
export function Wordmark() {
  return (
    <span className="wordmark" translate="no">
      chat<span className="wordmark__rig">rig</span>
    </span>
  );
}

/** A string with every mark taken out: for titles, labels and anything read as plain text. */
export function plain(text: string): string {
  return text.replace(/`/g, '');
}

function named(text: string, key: string): ReactNode[] {
  return text.split(/\b(chatrig)\b/).map((part, i) => (i % 2 ? <Wordmark key={`${key}-${i}`} /> : part));
}

/** The copy's marks as elements: `command` as code, the name as its wordmark. */
export function rich(text: string): ReactNode {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(/`([^`]+)`/g)) {
    if (m.index > last) out.push(...named(text.slice(last, m.index), `t${last}`));
    out.push(<code key={`c${m.index}`}>{m[1]}</code>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(...named(text.slice(last), `t${last}`));
  return <Fragment>{out}</Fragment>;
}
