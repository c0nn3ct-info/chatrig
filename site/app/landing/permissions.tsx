// The permission modes side by side: what each one does with each kind of action, from the docs' own table
// (Terminal and CLI, Permission modes). Each mode is named once, at the head of its column, with one line on what it
// is for under the name; nothing has to be pressed to read it.
//
// It is an Alloy Card at its hero size: the title and the note in the card's header, the table on the card's padding
// edge (its first column starts where the title does, as Alloy lines a card's content up). Each verdict is a glyph
// and a word, never colour alone. Where four columns get too narrow for their lines, the table gives way to the
// modes as rows of a list, each its name and its line, which say the same verdicts in words.
import { Card } from '@c0nn3ct-info/alloy';
import { Check, CircleHelp, X } from 'lucide-react';
import { MODE_TABLE, type Verdict, type Words } from '#app/landing/copy.ts';

const GLYPH: Record<Verdict, typeof Check> = { allowed: Check, asks: CircleHelp, refused: X };

export function Permissions({ w }: { w: Words['safety']['modes'] }) {
  return (
    <Card className="modes" size="hero" surface="quiet" title={w.label} description={w.note}>
      <table className="modes__table">
        <caption className="modes__caption">{w.label}</caption>
        <thead>
          <tr>
            <th scope="col" rowSpan={2} className="modes__corner">
              {w.action}
            </th>
            {w.options.map((o) => (
              <th key={o.value} scope="col" className="modes__name">
                {o.label}
              </th>
            ))}
          </tr>
          <tr>
            {w.options.map((o) => (
              <td key={o.value} className="modes__about">
                {w.about[o.value]}
              </td>
            ))}
          </tr>
        </thead>
        <tbody>
          {w.actions.map((action, i) => (
            <tr key={action}>
              <th scope="row">{action}</th>
              {w.options.map((o) => {
                const verdict = MODE_TABLE[o.value][i];
                const Glyph = GLYPH[verdict];
                return (
                  <td key={o.value} data-verdict={verdict}>
                    <span className="modes__verdict">
                      <Glyph aria-hidden="true" />
                      <span>{w.verdicts[verdict]}</span>
                    </span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <dl className="modes__list">
        {w.options.map((o) => (
          <div key={o.value} className="modes__row">
            <dt className="modes__row-name">{o.label}</dt>
            <dd className="modes__row-about">{w.about[o.value]}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
