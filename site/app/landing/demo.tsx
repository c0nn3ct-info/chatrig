// The hero's product: an agent client on the left, the web chat on the right, played beat by beat in step. Three
// tasks follow one another for as long as the demo is on screen (demo-script.ts): one ports code and has two
// sub-agents review it, one on a Gemini model; one writes text, has a second chat proofread it and has Gemini draw the
// cover; one has Gemini's Deep Research look for options and three sub-agents measure them. The lead agent works on
// Qwen Web, and the browser shows whichever web chat is being written in.
//
// Memory stays flat however long it runs: the state is two numbers (which task, which beat) and everything shown is
// replayed from the task's script on each render, so nothing accumulates, and the web chat draws only its last few
// messages. One timer at a time, stopped while the demo is off screen, while the tab is hidden, after Pause, and never
// started with reduced motion (the first task then stands finished).
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AssistantStatus, Badge, Button, MessageBubble, ProductFrame, Spinner } from '@c0nn3ct-info/alloy';
import {
  Check,
  ChevronDown,
  FilePen,
  FilePlus2,
  FileText,
  GitFork,
  ImageIcon,
  MessagesSquare,
  Pause,
  Play,
  Search,
  SquareTerminal,
  Telescope,
} from 'lucide-react';
import { Mark } from '#app/components/logo.tsx';
import { LOGOS } from '#app/landing/logos.tsx';
import type { Lang } from '#app/lib/i18n.ts';
import type { Provider, Words } from '#app/landing/copy.ts';
import { chatAddress, SHOWN_LINES, tasks, type Beat, type Code, type Icon, type Line, type Op, type Part } from '#app/landing/demo-script.ts';

type W = Words['demo'];

const ICON: Record<Icon, typeof FileText> = {
  read: FileText,
  write: FilePlus2,
  edit: FilePen,
  run: SquareTerminal,
  search: Search,
  agents: GitFork,
  image: ImageIcon,
  research: Telescope,
  ask: MessagesSquare,
};

/** A diff or a file shows this many lines; the rest is counted under it. */
const SHOWN = SHOWN_LINES;
/** The web chat draws only its last messages: the older ones have left over the top anyway. */
const KEPT = 4;

/* ------------------------------------------------------------------------------------------------ */
/* Replay: what both panels show after `beat` beats. Rebuilt from the script on each render, never stored. */

type Sub = { title: string; model?: string; step?: string; report?: string };
type Body =
  | { k: 'diff'; file: string; code: Code; lines: Line[]; shown: number }
  | { k: 'term'; cmd: string; lines: string[] }
  | { k: 'pic'; src: string; file: string }
  | { k: 'subs'; items: Sub[]; folded: boolean };
type Tool = { k: 'tool'; id: string; icon: Icon; title: string; arg?: string; done: boolean; meta?: string; body?: Body; out?: string };
type Item = { k: 'user'; id: string; text: string } | { k: 'say'; id: string; text: string } | Tool;
type Msg = { id: string; role: 'user' | 'model'; parts: Part[] };
type Chat = { id: string; title: string; busy: boolean; service: Provider; model: string };

function replay(beats: Beat[], beat: number) {
  const items: Item[] = [];
  const chats: Chat[] = [];
  const msgs = new Map<string, Msg[]>();
  let open: string | undefined;
  let answer = '';
  let n = 0;
  const tool = (id: string) => items.find((x): x is Tool => x.k === 'tool' && x.id === id);
  const apply = (op: Op) => {
    n += 1;
    switch (op.o) {
      case 'user':
        items.push({ k: 'user', id: `u${n}`, text: op.text });
        break;
      case 'say':
        items.push({ k: 'say', id: `s${n}`, text: op.text });
        break;
      case 'tool':
        items.push({ k: 'tool', id: op.id, icon: op.icon, title: op.title, arg: op.arg, done: false });
        break;
      case 'diff': {
        const t = tool(op.id);
        // A file appears with its first lines, as a client shows a write the moment it starts.
        if (t) t.body = { k: 'diff', file: op.file, code: op.code, lines: op.lines, shown: 3 };
        break;
      }
      case 'more': {
        const b = tool(op.id)?.body;
        if (b?.k === 'diff') b.shown += op.n;
        break;
      }
      case 'term': {
        const t = tool(op.id);
        if (t) t.body = { k: 'term', cmd: op.cmd, lines: op.lines };
        break;
      }
      case 'pic': {
        const t = tool(op.id);
        if (t) t.body = { k: 'pic', src: op.src, file: op.file };
        break;
      }
      case 'out': {
        const t = tool(op.id);
        if (t) t.out = op.text;
        break;
      }
      case 'done': {
        const t = tool(op.id);
        if (t) {
          t.done = true;
          t.meta = op.meta;
          if (t.body?.k === 'diff') t.body.shown = Math.max(t.body.shown, SHOWN);
        }
        break;
      }
      case 'subs': {
        const t = tool(op.id);
        if (t) t.body = { k: 'subs', items: op.items.map((item) => ({ ...item })), folded: false };
        break;
      }
      case 'sub': {
        const b = tool(op.id)?.body;
        const s = b?.k === 'subs' ? b.items[op.n - 1] : undefined;
        if (s) {
          if (op.step) s.step = op.step;
          if (op.report) s.report = op.report;
        }
        break;
      }
      case 'fold': {
        const b = tool(op.id)?.body;
        if (b?.k === 'subs') b.folded = true;
        break;
      }
      case 'answer':
        answer = op.text;
        break;
      case 'chat':
        chats.unshift({ id: op.chat, title: op.title, busy: false, service: op.service, model: op.model });
        open = op.chat;
        break;
      case 'open':
        open = op.chat;
        break;
      case 'busy': {
        const c = chats.find((x) => x.id === op.chat);
        if (c) c.busy = op.on;
        break;
      }
      case 'msg': {
        const list = msgs.get(op.chat) ?? [];
        list.push({ id: `m${n}`, role: op.role, parts: op.parts });
        msgs.set(op.chat, list);
        break;
      }
    }
  };
  const end = Math.min(beat, beats.length);
  for (let i = 0; i < end; i += 1) for (const op of beats[i]!.ops) apply(op);
  const shown = open ? (msgs.get(open) ?? []).slice(-KEPT) : [];
  const openChat = chats.find((c) => c.id === open);
  return { items, chats, open: openChat, shown, answer, done: beat >= beats.length };
}

/** What the status line says: the tool at work, or the sub-agents, or that the turn is over. */
function status(w: W, items: Item[], done: boolean) {
  if (done) return w.done;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const x = items[i]!;
    if (x.k !== 'tool' || x.done) continue;
    if (x.body?.k === 'subs') return `${w.working} · ${w.subagents(x.body.items.filter((s) => !s.report).length)}`;
    return `${w.working} · ${x.title}`;
  }
  return w.working;
}

/* ------------------------------------------------------------------------------------------------ */
/* Code: a few kinds of token in the palette's own hues, enough for a diff to read as code. */

const KEYWORDS: Record<Code, RegExp> = {
  rs: /^(?:pub|fn|let|mut|for|in|match|if|else|Some|None|struct|impl|use|crate|return|self|Self|true|false|derive)$/,
  ts: /^(?:export|interface|function|const|let|for|of|return|new|string|number|import|from)$/,
  md: /^$/,
};
const TOKEN = /(\/\/.*$|\/\*.*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\u\{[0-9A-Fa-f]+\}|\\.|[^'\\])')|('[a-z_]\w*)|(\b\d[\d_.]*\b)|(\b[A-Za-z_]\w*\b)|(`[^`]*`)/g;

function highlight(line: string, code: Code): ReactNode {
  if (code === 'md') {
    if (line.startsWith('#')) return <span className="tk-h">{line}</span>;
    return line.split(/(`[^`]*`)/).map((s, i) => (s.startsWith('`') ? <span key={i} className="tk-s">{s}</span> : s));
  }
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of line.matchAll(TOKEN)) {
    const i = m.index;
    if (i > last) out.push(line.slice(last, i));
    const [whole, comment, str, life, num, word] = m;
    const cls = comment ? 'tk-c' : str ? 'tk-s' : life ? 'tk-t' : num ? 'tk-n' : word && KEYWORDS[code].test(word) ? 'tk-k' : word && /^[A-Z]/.test(word) ? 'tk-t' : undefined;
    out.push(cls ? <span key={i} className={cls}>{whole}</span> : whole);
    last = i + whole.length;
  }
  if (last < line.length) out.push(line.slice(last));
  return out;
}

/** Paths and commands in the agent's words, set as code. */
function prose(text: string): ReactNode {
  return text.split(/(\b[\w./-]+\.(?:rs|ts|md)\b|cargo test|tokenize\(\))/).map((s, i) => (i % 2 ? <code key={i}>{s}</code> : s));
}

/* ------------------------------------------------------------------------------------------------ */
/* Hooks: motion, and whether the demo can be seen. */

function useReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);
  return reduced;
}

/** Whether the element is on screen and its tab is in front. */
function useOnScreen(ref: RefObject<HTMLElement | null>) {
  const [inView, setInView] = useState(false);
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setInView(!!e?.isIntersecting), { threshold: 0.2 });
    io.observe(el);
    const vis = () => setVisible(document.visibilityState === 'visible');
    vis();
    document.addEventListener('visibilitychange', vis);
    return () => {
      io.disconnect();
      document.removeEventListener('visibilitychange', vis);
    };
  }, [ref]);
  return inView && visible;
}

/* ------------------------------------------------------------------------------------------------ */
/* The agent's side. */

function ToolBody({ body, w }: { body: Body; w: W }) {
  if (body.k === 'diff') {
    const lines = body.lines.slice(0, Math.min(body.shown, SHOWN));
    const rest = body.lines.length - SHOWN;
    return (
      <div className="code">
        <p className="code__file">{body.file}</p>
        <pre className="code__body">
          {lines.map((l, i) => (
            <span key={i} className="code__line" data-k={l.k}>
              <span className="code__sign" aria-hidden="true">
                {l.k === 'add' ? '+' : l.k === 'del' ? '−' : ' '}
              </span>
              {highlight(l.t, body.code)}
            </span>
          ))}
        </pre>
        {body.shown >= SHOWN && rest > 0 ? <p className="code__more">{w.more(rest)}</p> : null}
      </div>
    );
  }
  if (body.k === 'term')
    return (
      <pre className="term">
        <span className="term__cmd">$ {body.cmd}</span>
        {body.lines.map((l, i) => (
          <span key={i} className={l.startsWith('test result: ok') ? 'term__ok' : undefined}>
            {l}
          </span>
        ))}
      </pre>
    );
  if (body.k === 'pic')
    return (
      <figure className="pic">
        <img src={body.src} width={512} height={286} alt="" decoding="async" />
        <figcaption>{body.file}</figcaption>
      </figure>
    );
  return (
    <div className="subs" data-folded={body.folded || undefined}>
      <ol className="subs__list">
        {body.items.map((s, i) => (
          <li key={i} className="sub" data-state={s.report ? 'done' : 'run'}>
            <span className="sub__mark">{s.report ? <Check aria-hidden="true" /> : <Spinner size="sm" delay={0} label={w.working} />}</span>
            <span className="sub__head">
              <span className="sub__name">{w.subagent(i + 1)}</span>
              {s.model ? <Badge tone="neutral" size="sm" className="sub__model">{s.model}</Badge> : null} {s.title}
            </span>
            <span className="sub__line">{s.report ?? s.step ?? ''}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function AgentItem({ item, w }: { item: Item; w: W }) {
  if (item.k === 'user') return <MessageBubble className="demo__prompt">{item.text}</MessageBubble>;
  if (item.k === 'say') return <p className="demo__say">{prose(item.text)}</p>;
  const Glyph = ICON[item.icon];
  return (
    <div className="call" data-state={item.done ? 'done' : 'run'}>
      <p className="call__head">
        <Glyph className="call__icon" aria-hidden="true" />
        <span className="call__title">{item.title}</span>
        {item.arg ? <span className="call__arg">{item.arg}</span> : null}
        <span className="call__end">
          {item.done ? (
            <>
              {item.meta ? <span className="call__meta">{item.meta}</span> : null}
              <Check className="call__check" aria-hidden="true" />
            </>
          ) : (
            <Spinner size="sm" delay={0} label={w.working} />
          )}
        </span>
      </p>
      {item.body ? <ToolBody body={item.body} w={w} /> : null}
      {item.out ? <p className="call__out">{item.out}</p> : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------ */
/* The web chat's side. */

function MsgParts({ parts }: { parts: Part[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.k === 'text' ? (
          <p key={i} className="chat__text">
            {p.t}
          </p>
        ) : p.k === 'raw' ? (
          <pre key={i} className="chat__raw" style={{ '--clamp': p.clamp } as React.CSSProperties}>
            {p.t}
          </pre>
        ) : (
          <img key={i} className="chat__img" src={p.src} width={512} height={286} alt="" decoding="async" />
        ),
      )}
    </>
  );
}

/* ------------------------------------------------------------------------------------------------ */

export function Demo({ w, lang }: { w: W; lang: Lang }) {
  const host = useRef<HTMLDivElement>(null);
  const [scene, setScene] = useState(0);
  const [beat, setBeat] = useState<number>(Number.POSITIVE_INFINITY); // finished on the server and without script
  const [paused, setPaused] = useState(false);
  const [started, setStarted] = useState(false);
  const reduced = useReducedMotion();
  const onScreen = useOnScreen(host);

  const all = useMemo(() => tasks(lang), [lang]);
  const count = all.length;
  const task = all[scene % count]!;
  const beats = task.beats;
  const v = replay(beats, beat);
  // The browser shows the web chat being written in; before the first chat, Qwen Web, where the lead agent works.
  const service: Provider = v.open?.service ?? 'qwen';

  // The first time it is seen, the first task starts from its prompt.
  useEffect(() => {
    if (reduced || started || !onScreen) return;
    setStarted(true);
    setBeat(0);
  }, [reduced, started, onScreen]);

  // One timer: the beat in hand, then the next. At the end of a task the next one starts; after the last, the first.
  useEffect(() => {
    if (reduced || !started || paused || !onScreen) return;
    const delay = beat === 0 ? 500 : (beats[beat - 1]?.ms ?? 600);
    const timer = window.setTimeout(() => {
      if (beat >= beats.length) {
        setScene((n) => (n + 1) % count);
        setBeat(0);
      } else setBeat((b) => b + 1);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [reduced, started, paused, onScreen, beat, beats, count]);

  const Logo = LOGOS[service];
  const running = started && !reduced && !paused;

  return (
    <div className="demo" ref={host}>
      <div className="demo__agent" role="group" aria-label={w.agent}>
        <div className="demo__bar">
          <Mark className="demo__mark" />
          <span className="demo__title">{task.title}</span>
          <Badge tone="neutral" size="sm" className="demo__model">{w.lead}</Badge>
        </div>
        <div className="demo__thread" key={scene}>
          <div className="demo__flow">
            {v.items.map((item) => (
              <AgentItem key={item.id} item={item} w={w} />
            ))}
            {v.answer ? <p className="demo__answer">{prose(v.answer)}</p> : null}
          </div>
        </div>
        <div className="demo__foot">
          <AssistantStatus state={v.done || !running ? 'idle' : 'working'} className="demo__status">
            {running ? status(w, v.items, v.done) : w.done}
          </AssistantStatus>
          {started && !reduced ? (
            <Button variant="bare" size="sm" icon={paused ? <Play /> : <Pause />} onClick={() => setPaused((p) => !p)}>
              {paused ? w.play : w.pause}
            </Button>
          ) : null}
        </div>
      </div>

      <ProductFrame device="browser" address={chatAddress(service, v.open?.id ?? 'home')} caption={null} className="demo__browser">
        <div className="chat" data-service={service} aria-hidden="true">
          <div className="chat__main">
            <p className="chat__head" key={service}>
              <Logo className="chat__logo" />
              {v.open?.model ?? w.providers[service].model}
              <ChevronDown aria-hidden="true" />
            </p>
            <div className="chat__body" key={`${scene}-${v.open?.id}`}>
              <div className="chat__flow">
                {v.shown.map((m) => (
                  <Fragment key={m.id}>
                    {m.role === 'user' ? (
                      <div className="chat__msg chat__msg--user">
                        <MsgParts parts={m.parts} />
                      </div>
                    ) : (
                      <div className="chat__msg chat__msg--model">
                        <Logo className="chat__avatar" />
                        <div className="chat__reply">
                          <MsgParts parts={m.parts} />
                        </div>
                      </div>
                    )}
                  </Fragment>
                ))}
              </div>
            </div>
          </div>
        </div>
      </ProductFrame>
    </div>
  );
}
