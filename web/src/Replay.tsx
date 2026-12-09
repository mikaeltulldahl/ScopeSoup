// Rewind (#454): the Overview as it was, one change to the Items at a time, rebuilt by the server from the meta branch's history. It
// stands in for the live Overview under the same header (main.tsx): the same lanes and cards, inert, so nothing in them can be pressed,
// under a slim time bar. The clean view leaves only the board and a line of what happened, without names, for recording the screen.

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { BoardView, PastStepView } from "./api.ts";
import { fetchPastBoard, fetchReplay, PastTime } from "./api.ts";
import { awaySince } from "./lastActed.ts";
import { Overview } from "./Overview.tsx";
import { happenings, startOf, STEP_MS, withoutNames } from "./replay.ts";
import "./replay.css";

type Step = PastStepView;
type Shown = { is: "loading" } | { is: "none"; text: string } | { is: "steps"; steps: Step[] };

/** A symbol shown as text, not as a coloured emoji. */
const sym = (symbol: string): string => symbol + String.fromCharCode(0xfe0e);
const back = <a class="button past-back" href="#/" title="Back to the board as it is now" aria-label="Back to now">{sym("⏹")} Now</a>;

export function Replay() {
  const [shown, setShown] = useState<Shown>({ is: "loading" });
  useEffect(() => {
    fetchReplay().then(
      ({ steps }) => setShown(steps.length > 0 ? { is: "steps", steps } : { is: "none", text: "No Item has changed on the meta branch yet." }),
      (error: unknown) => setShown({ is: "none", text: error instanceof Error ? error.message : String(error) }),
    );
  }, []);
  if (shown.is === "steps") return <Player steps={shown.steps} />;
  return (
    <section class="past-bar" aria-label="Rewind">
      <div class="past-row"><b class="past-mark">The past</b><span class="past-files">{back}</span></div>
      <p>{shown.is === "loading" ? "Loading…" : shown.text}</p>
    </section>
  );
}

const when = (iso: string): string => new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

const clock = (iso: string): string => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function Player({ steps }: { steps: Step[] }) {
  const [index, setIndex] = useState(() => startOf(steps, awaySince()));
  const [playing, setPlaying] = useState(false);
  const [view, setView] = useState<"controls" | "clean">("controls");
  const last = steps.length - 1;
  // The boards of this step, the one before and the next two, fetched as they are needed; no others are kept.
  const boards = useRef(new Map<string, BoardView | "loading">());
  const [, loaded] = useState(0);
  const near = [index - 1, index, index + 1, index + 2].flatMap((place) => steps[place]?.commit ?? []);
  useEffect(() => {
    for (const commit of [...boards.current.keys()]) if (!near.includes(commit)) boards.current.delete(commit);
    for (const commit of near) {
      if (boards.current.has(commit)) continue;
      boards.current.set(commit, "loading");
      fetchPastBoard(commit).then(
        (board) => {
          if (!boards.current.has(commit)) return;
          boards.current.set(commit, board);
          loaded((count) => count + 1);
        },
        () => boards.current.delete(commit),
      );
    }
  }, [index]);
  const boardOf = (place: number): BoardView | undefined => {
    const board = boards.current.get(steps[place]?.commit ?? "");
    return board === "loading" ? undefined : board;
  };
  // Until a step's board is here the one before stays.
  const shown = useRef<BoardView>();
  shown.current = boardOf(index) ?? shown.current;
  const ready = boardOf(index + 1) !== undefined;
  useEffect(() => {
    if (!playing) return;
    if (index === last) return setPlaying(false);
    if (!ready) return;
    const timer = window.setTimeout(() => setIndex(index + 1), STEP_MS);
    return () => window.clearTimeout(timer);
  }, [playing, index, ready]);
  const toggle = () => {
    if (!playing && index === last) setIndex(startOf(steps, awaySince()));
    setPlaying(!playing);
  };
  const step = (by: number) => {
    setPlaying(false);
    setIndex(Math.min(last, Math.max(0, index + by)));
  };
  const before = boardOf(index - 1);
  const now = boardOf(index);
  const said = before && now ? happenings(before, now).map(({ what, words }) => `${what}: ${words}`) : [];
  // In the clean view Space plays and pauses and Esc brings the controls back; with the controls the arrow keys go up and down the
  // list of events (up is newer), except in a field of their own.
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (view === "clean" && event.key === "Escape") setView("controls");
      else if (view === "clean" && event.key === " ") toggle();
      else if (view === "controls" && (event.key === "ArrowUp" || event.key === "ArrowDown") && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement)) step(event.key === "ArrowUp" ? 1 : -1);
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const at = steps[index]!.at;
  // The row of the step shown stays in sight while it plays.
  const current = useRef<HTMLLIElement>(null);
  useEffect(() => current.current?.scrollIntoView({ block: "nearest" }), [index, view]);
  // Drawn again only for another board, so that a press of Play does not start the glides anew.
  const board = useMemo(() => shown.current && (
    <PastTime.Provider value={Date.parse(shown.current.now)}>
      <div class="past-board" inert>
        <Overview board={view === "clean" ? withoutNames(shown.current) : shown.current} busy onSwitch={() => undefined} />
      </div>
    </PastTime.Provider>
  ), [shown.current, view]);

  if (view === "clean") {
    return (
      <main class="past-clean">
        {board}
        <p class="past-caption">
          <b class="past-mark">The past</b>
          <time class="num" dateTime={at}>{when(at)}</time>
          <span class="past-said">{said.slice(0, 2).map((line) => <span key={line}>{line}</span>)}</span>
        </p>
      </main>
    );
  }
  const button = (symbol: string, label: string, onClick: () => void, off = false, extra = "") => (
    <button type="button" class={`past-sym${extra}`} title={label} aria-label={label} disabled={off} onClick={onClick}>{sym(symbol)}</button>
  );
  return (
    <>
      <section class="past-bar" aria-label="Rewind">
        <div class="past-row">
          <b class="past-mark" title="Rebuilt from the Items on the meta branch: what only Scope Soup's own store knew then, such as the switches and the usage, is not shown.">The past</b>
          <time class="past-time num" dateTime={at}>{when(at)}</time>
          {button("⏮", "To the start", () => step(-index), index === 0)}
          {button("◁", "One change back", () => step(-1), index === 0)}
          {button(playing ? "⏸" : "▶", playing ? "Pause" : "Play", toggle, false, " past-play")}
          {button("▷", "One change forward", () => step(1), index === last)}
          {button("⏭", "To the newest change", () => step(last - index), index === last)}
          <input class="past-scrub" type="range" min={0} max={last} value={index} aria-label="Change" title={`Change ${index + 1} of ${steps.length}`} onInput={(event) => step(Number((event.target as HTMLInputElement).value) - index)} />
          <span class="past-count num">{index + 1} / {steps.length}</span>
          <button type="button" title="Only the board, without names, for recording the screen. Space plays and pauses, Esc brings this back." onClick={() => setView("clean")}>Clean view</button>
          <span class="past-files">{back}</span>
        </div>
        <p class="past-said">{said[0] ?? ""}</p>
      </section>
      <div class="past-layout">
        {board ?? <p class="empty">Loading…</p>}
        <aside class="past-events" aria-label="Events">
          <div class="past-events-head">
            <b>Events</b>
            <a class="past-close" href="#/" title="Back to the board as it is now" aria-label="Close">✕</a>
          </div>
          <ol>
            {steps.map((each, place) => ({ each, place })).reverse().map(({ each, place }) => (
              <li key={each.commit} ref={place === index ? current : undefined} aria-current={place === index ? "step" : undefined}>
                <button type="button" onClick={() => step(place - index)}>
                  <span class="past-event">{each.label}</span>
                  <span class="past-event-meta muted num">{clock(each.at)}{each.who ? ` · ${each.who}` : ""}</span>
                </button>
              </li>
            ))}
          </ol>
        </aside>
      </div>
    </>
  );
}
