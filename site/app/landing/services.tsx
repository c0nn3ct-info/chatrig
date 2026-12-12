// The web chats as a showcase: a tab for each one and one for the next, and the chosen one's page in a card under
// them, which says how a request reaches the service and which of its tools the agent calls there. The pages turn
// by themselves, one every eight seconds, and a line along the current tab's foot fills while its page is up.
//
// The turning waits while anything holds the set: a mouse over it, keyboard focus in it, the set out of view or the
// browser tab hidden. A wait pauses the clock rather than restarting it. A page picked by hand (a press, or the arrow
// keys on the tabs) stops the turning for good. Every page is in the markup, stacked in one grid cell, so the card
// is as tall as the tallest page and the band never jumps as they turn.
import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Card, TextLink } from '@c0nn3ct-info/alloy';
import { Plus } from 'lucide-react';
import type { Words } from '#app/landing/copy.ts';
import { BrandMark, type BrandKey } from '#app/landing/marks.tsx';
import { rich } from '#app/landing/rich.tsx';

type W = Words['services'];

/** How long a page stays up while the set turns. */
export const TURN_MS = 8000;

type Hold = 'hover' | 'focus' | 'away' | 'hidden';

/** What holds the set's clock, listened for on the set itself and on the document. It starts held as away, until
 *  the set has been seen. */
function useHeld(root: RefObject<HTMLElement | null>): boolean {
  const [holds, setHolds] = useState<Record<Hold, boolean>>({ hover: false, focus: false, away: true, hidden: false });
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const put = (key: Hold, value: boolean) => setHolds((h) => (h[key] === value ? h : { ...h, [key]: value }));
    // A finger has no hover; a press on a tab stops the turning anyway.
    const over = (e: PointerEvent) => e.pointerType !== 'touch' && put('hover', true);
    const leave = () => put('hover', false);
    // Focus the keyboard brought; a click focuses a tab too, and its press has already stopped the turning.
    const focus = (e: FocusEvent) => put('focus', e.target instanceof Element && e.target.matches(':focus-visible'));
    const blur = (e: FocusEvent) => {
      if (!(e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) put('focus', false);
    };
    const seen = () => put('hidden', document.hidden);
    const watch = new IntersectionObserver((entries) => put('away', !entries[entries.length - 1]!.isIntersecting), { threshold: 0.3 });
    el.addEventListener('pointerover', over);
    el.addEventListener('pointerleave', leave);
    el.addEventListener('focusin', focus);
    el.addEventListener('focusout', blur);
    document.addEventListener('visibilitychange', seen);
    watch.observe(el);
    seen();
    return () => {
      el.removeEventListener('pointerover', over);
      el.removeEventListener('pointerleave', leave);
      el.removeEventListener('focusin', focus);
      el.removeEventListener('focusout', blur);
      document.removeEventListener('visibilitychange', seen);
      watch.disconnect();
    };
  }, [root]);
  return Object.values(holds).some(Boolean);
}

/** The page shown, whether the set still turns by itself, and whether its clock runs now. */
export function useTurning(count: number, root: RefObject<HTMLElement | null>) {
  const [index, setIndex] = useState(0);
  const [auto, setAuto] = useState(true);
  const held = useHeld(root);
  const running = auto && !held;
  const left = useRef(TURN_MS);
  const shown = useRef(index);
  useEffect(() => {
    // A new page gets the whole time; a page that was held gets what it had left.
    if (shown.current !== index) {
      shown.current = index;
      left.current = TURN_MS;
    }
    if (!running) return;
    const start = performance.now();
    const timer = setTimeout(() => setIndex((i) => (i + 1) % count), left.current);
    return () => {
      clearTimeout(timer);
      left.current = Math.max(0, left.current - (performance.now() - start));
    };
  }, [index, running, count]);
  const pick = (i: number) => {
    setAuto(false);
    setIndex(i);
  };
  return { index, auto, running, pick };
}

export function Services({ w }: { w: W }) {
  const root = useRef<HTMLDivElement>(null);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const id = useId();
  const count = w.cards.length + 1;
  const { index, auto, running, pick } = useTurning(count, root);
  const tabId = (i: number) => `${id}-tab-${i}`;
  const pageId = (i: number) => `${id}-page-${i}`;

  // The tabs are one stop for Tab; the arrows, Home and End move along them and open the page they reach.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const to = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: count - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = (to + count) % count;
    pick(next);
    tabs.current[next]?.focus();
  };

  const tab = (i: number, logo: ReactNode, name: string, meta: string, ghost = false) => (
    <button
      key={i}
      ref={(el) => {
        tabs.current[i] = el;
      }}
      type="button"
      role="tab"
      id={tabId(i)}
      aria-selected={i === index}
      aria-controls={pageId(i)}
      tabIndex={i === index ? 0 : -1}
      className={`showcase__tab al-state${ghost ? ' showcase__tab--ghost' : ''}`}
      onClick={() => pick(i)}
    >
      <span className="showcase__tab-logo">{logo}</span>
      <span className="showcase__tab-name">{name}</span>
      <span className="showcase__tab-meta">{meta}</span>
      <span className="showcase__clock" aria-hidden="true" />
    </button>
  );

  const page = (i: number, body: ReactNode) => (
    <div key={i} role="tabpanel" id={pageId(i)} aria-labelledby={tabId(i)} className="showcase__page" data-on={i === index ? '' : undefined}>
      {body}
    </div>
  );

  const ghost = w.ghost;
  return (
    <div
      ref={root}
      className="showcase"
      data-auto={auto ? '' : undefined}
      data-run={running ? '' : undefined}
      style={{ '--showcase-turn': `${TURN_MS}ms` } as CSSProperties}
    >
      <div className="showcase__tabs" role="tablist" aria-label={w.tabs} onKeyDown={onKeyDown}>
        {w.cards.map((card, i) =>
          tab(i, <BrandMark name={card.key as BrandKey} />, card.name, w.count(card.tools.length)),
        )}
        {tab(w.cards.length, <Plus />, ghost.tab, ghost.meta, true)}
      </div>
      <Card className="showcase__card" surface="quiet">
        <div className="showcase__pages">
          {w.cards.map((card, i) =>
            page(
              i,
              <>
                <div className="showcase__words">
                  <div className="showcase__head">
                    <BrandMark name={card.key as BrandKey} className="showcase__logo" />
                    <h3 className="showcase__name">{card.name}</h3>
                    <span className="showcase__meta">{card.meta}</span>
                  </div>
                  <p className="showcase__how">{rich(card.how)}</p>
                  <p className="showcase__note">{rich(card.note)}</p>
                  <TextLink href={card.href}>{card.link}</TextLink>
                </div>
                <div>
                  <p className="showcase__label">{w.tools}</p>
                  <ul className="showcase__tools">
                    {card.tools.map((t) => (
                      <li key={t.icon} className="tool">
                        <BrandMark name={t.icon as BrandKey} className="tool__icon" />
                        <span className="tool__label">{t.label}</span>
                        <samp className="tool__call">
                          {t.tool}
                          {t.arg ? <span> {t.arg}</span> : null}
                        </samp>
                      </li>
                    ))}
                  </ul>
                </div>
              </>,
            ),
          )}
          {page(
            w.cards.length,
            <>
              <div className="showcase__words">
                <div className="showcase__head">
                  <span className="showcase__logo showcase__logo--ghost" aria-hidden="true">
                    <Plus />
                  </span>
                  <h3 className="showcase__name">{ghost.name}</h3>
                  <samp className="showcase__meta">{ghost.path}</samp>
                </div>
                <p className="showcase__how">{rich(ghost.text)}</p>
                <TextLink href={ghost.href}>{ghost.link}</TextLink>
              </div>
              <div>
                <p className="showcase__label">{ghost.label}</p>
                <ol className="showcase__tools showcase__tools--steps">
                  {ghost.steps.map((s, n) => (
                    <li key={s.code} className="tool">
                      <span className="tool__icon tool__num" aria-hidden="true">
                        {n + 1}
                      </span>
                      <span className="tool__label">{s.title}</span>
                      <samp className="tool__call">{s.code}</samp>
                    </li>
                  ))}
                </ol>
              </div>
            </>,
          )}
        </div>
      </Card>
    </div>
  );
}
