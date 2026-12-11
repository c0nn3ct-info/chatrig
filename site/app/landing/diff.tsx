// One diff for the whole page: a file's lines, the added and removed ones on the success and danger tints, a sign
// before each. The demo's edits and the agent's edit scene both draw it, so an edit looks the same wherever it shows.
import type { ReactNode } from 'react';

export type DiffLine = { k?: 'add' | 'del'; t: ReactNode };

export function Diff({ file, lines, more, label }: { file?: string; lines: DiffLine[]; more?: string; label?: string }) {
  return (
    <div className="code">
      {file ? <p className="code__file">{file}</p> : null}
      <pre className="code__body" aria-label={label}>
        {lines.map((l, i) => (
          <span key={i} className="code__line" data-k={l.k}>
            <span className="code__sign" aria-hidden="true">
              {l.k === 'add' ? '+' : l.k === 'del' ? '−' : ' '}
            </span>
            {l.t}
          </span>
        ))}
      </pre>
      {more ? <p className="code__more">{more}</p> : null}
    </div>
  );
}
