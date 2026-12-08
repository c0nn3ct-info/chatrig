// Install, as a timeline: four steps down one rail, each with what to do on the left and the commands on the right,
// and what the step leaves behind under its words. The third step picks the client the way SDK docs pick a
// language: a grid of the clients' marks in their groups, and the chosen one's setup under it.
import { useState } from 'react';
import { CodeBlock } from '@c0nn3ct-info/alloy';
import { Check } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Lang } from '#app/lib/i18n.ts';
import type { Words } from '#app/landing/copy.ts';
import { CLIENTS, setupFor, type ClientKey, type Group } from '#app/landing/connect.ts';
import { BrandMark } from '#app/landing/marks.tsx';
import { rich } from '#app/landing/rich.tsx';

type W = Words['install'];

function Step({ n, title, text, result, wide, children }: { n: number; title: string; text: string; result?: string; wide?: boolean; children: ReactNode }) {
  return (
    <li className={wide ? 'timeline__step timeline__step--wide' : 'timeline__step'}>
      <span className="timeline__node" aria-hidden="true">
        {n}
      </span>
      <div className="timeline__words">
        <h3 className="timeline__title">{title}</h3>
        <p className="timeline__text">{rich(text)}</p>
        {result ? (
          <p className="timeline__result">
            <Check aria-hidden="true" />
            <span>{rich(result)}</span>
          </p>
        ) : null}
      </div>
      <div className="timeline__work">{children}</div>
    </li>
  );
}

function Picker({ w, lang }: { w: W['steps']['connect']; lang: Lang }) {
  const [key, setKey] = useState<ClientKey>('t3');
  const chosen = CLIENTS.find((c) => c.key === key)!;
  const setup = setupFor(lang, key);
  return (
    <div className="picker">
      {(['acp', 'api', 'shell'] as const satisfies readonly Group[]).map((g) => (
        <div key={g} className="picker__group" role="group" aria-label={w.groups[g]}>
          <p className="picker__label">{w.groups[g]}</p>
          <div className="picker__grid">
            {CLIENTS.filter((c) => c.group === g).map((c) => (
              <button key={c.key} type="button" className="picker__item" aria-pressed={c.key === key} onClick={() => setKey(c.key)}>
                <BrandMark name={c.mark} className="picker__mark" />
                <span className="picker__name">{c.name}</span>
              </button>
            ))}
          </div>
        </div>
      ))}
      <div className="picker__setup" aria-live="polite">
        <p className="picker__text">
          <strong>{chosen.name}.</strong> {setup.text}
        </p>
        <CodeBlock label={setup.label} code={setup.code} />
      </div>
    </div>
  );
}

export function Install({ w, lang }: { w: W; lang: Lang }) {
  const { install, signin, connect, first } = w.steps;
  return (
    <ol className="timeline" aria-label={w.label}>
      <Step n={1} title={install.title} text={install.text} result={install.result}>
        <CodeBlock label={install.label} code={install.code} />
      </Step>
      <Step n={2} title={signin.title} text={signin.text} result={signin.result}>
        <CodeBlock label={signin.label} code={signin.code} />
      </Step>
      <Step n={3} title={connect.title} text={connect.text} wide>
        <Picker w={connect} lang={lang} />
      </Step>
      <Step n={4} title={first.title} text={first.text}>
        <CodeBlock label={first.label} code={first.code} />
      </Step>
    </ol>
  );
}
