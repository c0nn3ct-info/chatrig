// Install, as Alloy's Steps: four steps down one rail, each with what to do and what it leaves behind, and the
// commands beside them. The third step picks the client the way SDK docs pick a language: a grid of the clients'
// marks in their groups, one chosen among all of them, and the chosen one's setup under it.
import { useState } from 'react';
import { CodeBlock, Step, Steps } from '@c0nn3ct-info/alloy';
import type { Lang } from '#app/lib/i18n.ts';
import type { Words } from '#app/landing/copy.ts';
import { CLIENTS, setupFor, type ClientKey, type Group } from '#app/landing/connect.ts';
import { BrandMark } from '#app/landing/marks.tsx';
import { rich } from '#app/landing/rich.tsx';

type W = Words['install'];

/** One client among all of them: radios under one name, so a screen reader hears a choice of one and the arrow keys
 *  walk every client, group to group. Each tile is the radio's label. */
function Picker({ w, lang }: { w: W['steps']['connect']; lang: Lang }) {
  const [key, setKey] = useState<ClientKey>('t3');
  const chosen = CLIENTS.find((c) => c.key === key)!;
  const setup = setupFor(lang, key);
  return (
    <div className="picker">
      <div className="picker__groups" role="radiogroup" aria-label={w.title}>
        {(['acp', 'api', 'shell'] as const satisfies readonly Group[]).map((g) => (
          <div key={g} className="picker__group" role="group" aria-label={w.groups[g]}>
            <p className="picker__label" aria-hidden="true">
              {w.groups[g]}
            </p>
            <div className="picker__grid">
              {CLIENTS.filter((c) => c.group === g).map((c) => (
                <label key={c.key} className="picker__item al-state">
                  <input
                    type="radio"
                    className="picker__radio"
                    name="install-client"
                    value={c.key}
                    checked={c.key === key}
                    onChange={() => setKey(c.key)}
                  />
                  <BrandMark name={c.mark} className="picker__mark" />
                  <span className="picker__name">{c.name}</span>
                </label>
              ))}
            </div>
          </div>
        ))}
      </div>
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
    <Steps label={w.label}>
      <Step title={install.title} result={rich(install.result)} media={<CodeBlock label={install.label} code={install.code} />}>
        {rich(install.text)}
      </Step>
      <Step title={signin.title} result={rich(signin.result)} media={<CodeBlock label={signin.label} code={signin.code} />}>
        {rich(signin.text)}
      </Step>
      <Step title={connect.title} wide media={<Picker w={connect} lang={lang} />}>
        {rich(connect.text)}
      </Step>
      <Step title={first.title} media={<CodeBlock label={first.label} code={first.code} />}>
        {rich(first.text)}
      </Step>
    </Steps>
  );
}
