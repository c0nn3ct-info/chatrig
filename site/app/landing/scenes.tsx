// The agent band: four chapters, each one part of the agent with a piece of it to press, drawn from Alloy's own
// components the way a client shows them. An edit waiting for approval, subagents at work, the rewind points and
// what is left of the limits. Illustrative (the caption says so); every behaviour shown is one the docs describe.
//
// From 900 wide, in a window at least 640 tall and with motion welcome, the chapters pass on the left and one stage
// stays on the right (position: sticky) showing the piece of the chapter in view, as Alloy's Landing template does.
// A chapter takes the stage when its top rises past 45% of the window and gives it back only when that top falls
// under 65%, so small moves both ways change nothing. Otherwise, and before script runs, each chapter carries its
// own piece under its words, and nothing is hidden.
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Button,
  Card,
  Gauge,
  GuideList,
  List,
  ListItem,
  Spinner,
} from "@c0nn3ct-info/alloy";
import { Check, CircleDashed, RotateCcw, X } from "lucide-react";
import type { Words } from "#app/landing/copy.ts";
import { rich } from "#app/landing/rich.tsx";

type Scene = "edit" | "subagents" | "rewind" | "limits";
type W = Words["agent"];

const SCENES: Scene[] = ["edit", "subagents", "rewind", "limits"];
const WIDE =
  "(min-width: 900px) and (min-height: 640px) and (prefers-reduced-motion: no-preference)";

function Edit({ w }: { w: W["scenes"]["edit"] }) {
  const [answer, setAnswer] = useState<"once" | "always" | "reject" | null>(
    null,
  );
  return (
    <Card
      className="scene__card"
      surface="raised"
      size="sm"
      title={w.card}
      description={w.meta}
      footer={
        answer ? (
          <div className="scene__answer" aria-live="polite">
            <span
              className="scene__result"
              data-tone={answer === "reject" ? "danger" : "success"}
            >
              {answer === "reject" ? (
                <X aria-hidden="true" />
              ) : (
                <Check aria-hidden="true" />
              )}
              {w.answers[answer]}
            </span>
            <Button
              variant="bare"
              size="sm"
              icon={<RotateCcw />}
              onClick={() => setAnswer(null)}
            >
              {w.again}
            </Button>
          </div>
        ) : (
          <div className="scene__actions">
            <Button variant="ink" size="sm" onClick={() => setAnswer("once")}>
              {w.allowOnce}
            </Button>
            <Button
              variant="neutral"
              size="sm"
              onClick={() => setAnswer("always")}
            >
              {w.allowAlways}
            </Button>
            <Button
              variant="bare"
              size="sm"
              onClick={() => setAnswer("reject")}
            >
              {w.reject}
            </Button>
          </div>
        )
      }
    >
      <pre className="diff" aria-label={w.card}>
        {w.lines.map((line, i) => (
          <span key={i} className="diff__line" data-kind={line.kind}>
            <span className="diff__sign" aria-hidden="true">
              {line.kind === "del" ? "−" : line.kind === "ins" ? "+" : " "}
            </span>
            {line.text}
            {"\n"}
          </span>
        ))}
      </pre>
    </Card>
  );
}

function Subagents({ w }: { w: W["scenes"]["subagents"] }) {
  const mark = {
    done: (
      <Check className="scene__state" data-tone="success" aria-hidden="true" />
    ),
    running: <Spinner size="sm" delay={0} />,
    queued: <CircleDashed className="scene__state" aria-hidden="true" />,
  };
  return (
    <List label={w.label} surface="raised" className="scene__list">
      {w.rows.map((row) => (
        <ListItem
          key={row.title}
          wrap
          leading={mark[row.state]}
          title={row.title}
          subtitle={row.context}
          trailing={<span className="scene__label">{w.states[row.state]}</span>}
        />
      ))}
    </List>
  );
}

function Rewind({ w }: { w: W["scenes"]["rewind"] }) {
  const last = String(w.items.length - 1);
  const [current, setCurrent] = useState<string>(last);
  const [rewound, setRewound] = useState<string | null>(null);
  return (
    <Card className="scene__card" surface="raised" size="sm">
      <GuideList
        label={w.label}
        marker="number"
        progress={false}
        current={current}
        onCurrentChange={(id) => {
          setCurrent(id);
          setRewound(null);
        }}
        items={w.items.map((it, i) => ({
          id: String(i),
          label: `${it.prompt} · ${it.files}`,
        }))}
      />
      <div className="scene__rewind" aria-live="polite">
        {rewound === current ? (
          <span className="scene__result" data-tone="success">
            <Check aria-hidden="true" />
            {w.done}
          </span>
        ) : (
          <Button
            variant="ink"
            size="sm"
            icon={<RotateCcw />}
            onClick={() => setRewound(current)}
          >
            {w.action}
          </Button>
        )}
        <code className="scene__command">/rewind {Number(current) + 1}</code>
      </div>
    </Card>
  );
}

function Limits({ w }: { w: W["scenes"]["limits"] }) {
  return (
    <Card
      className="scene__card"
      surface="raised"
      size="sm"
      title={w.heading}
      description={w.note}
    >
      <div className="scene__gauges">
        {w.gauges.map((g) => (
          <Gauge
            key={g.label}
            label={g.label}
            value={g.value}
            unit="%"
            size="sm"
            color="var(--accent)"
            showScale={false}
          />
        ))}
      </div>
    </Card>
  );
}

function Piece({ scene, w }: { scene: Scene; w: W }): ReactNode {
  if (scene === "edit") return <Edit w={w.scenes.edit} />;
  if (scene === "subagents") return <Subagents w={w.scenes.subagents} />;
  if (scene === "rewind") return <Rewind w={w.scenes.rewind} />;
  return <Limits w={w.scenes.limits} />;
}

/** Whether the window holds the pinned stage: wide and tall enough, with motion welcome. False until script runs. */
function useWide() {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = matchMedia(WIDE);
    const update = () => setWide(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return wide;
}

/** The chapter in view: the next takes over past 45% of the window, the previous comes back under 65%. */
function useChapter(
  enabled: boolean,
  chapters: React.RefObject<(HTMLElement | null)[]>,
) {
  const [active, setActive] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const tops = (chapters.current ?? []).map(
        (el) => el?.getBoundingClientRect().top ?? Infinity,
      );
      const h = window.innerHeight;
      setActive((now) => {
        let next = now;
        while (next < tops.length - 1 && tops[next + 1] < h * 0.45) next += 1;
        while (next > 0 && tops[next] > h * 0.65) next -= 1;
        return next;
      });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(read);
    };
    read();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [enabled, chapters]);
  return active;
}

export function AgentChapters({ w }: { w: W }) {
  const wide = useWide();
  const chapters = useRef<(HTMLElement | null)[]>([]);
  const active = useChapter(wide, chapters);
  return (
    <div className="chapters" data-wide={wide || undefined}>
      {/* The list and the stage share one box, so the pinned stage stops where the last chapter ends. */}
      <div className="chapters__main">
        <ol className="chapters__list" aria-label={w.label}>
          {SCENES.map((scene, i) => {
            const s = w.scenes[scene];
            return (
              <li
                key={scene}
                ref={(el) => {
                  chapters.current[i] = el;
                }}
                className="chapter"
                data-active={wide && i === active ? "" : undefined}
              >
                <div className="chapter__words">
                  <h3 className="chapter__title">{s.title}</h3>
                  <p className="chapter__about">{rich(s.about)}</p>
                </div>
                {wide ? null : (
                  <div className="chapter__piece">
                    <Piece scene={scene} w={w} />
                  </div>
                )}
              </li>
            );
          })}
        </ol>
        {wide ? (
          <div className="chapters__stage">
            <div className="chapters__pieces">
              {SCENES.map((scene, i) => (
                <div
                  key={scene}
                  className="chapters__piece"
                  data-on={i === active ? "" : undefined}
                  inert={i !== active}
                  aria-hidden={i !== active}
                >
                  <Piece scene={scene} w={w} />
                </div>
              ))}
            </div>
            <p className="chapters__caption">{w.caption}</p>
          </div>
        ) : null}
      </div>
      <div className="chapters__foot">
        <p className="chapters__also">{w.also}</p>
        {wide ? null : <p className="chapters__caption">{w.caption}</p>}
      </div>
    </div>
  );
}
