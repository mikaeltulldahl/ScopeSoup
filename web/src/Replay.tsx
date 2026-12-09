// Replay (#454): the board as it was, one change to the Items at a time, rebuilt by the server from the meta branch's history. The same
// overview at that step's time, inert, so nothing in it can be pressed. The clean view leaves only the board and a line of what
// happened, without names, for recording the screen.

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { BoardView } from "./api.ts";
import { fetchPastBoard, fetchReplay, PastTime } from "./api.ts";
import { awaySince } from "./lastActed.ts";
import { Overview } from "./Overview.tsx";
import { happenings, startOf, STEP_MS, withoutNames } from "./replay.ts";
import "./replay.css";

type Step = { commit: string; at: string };
type Shown = { is: "loading" } | { is: "none"; text: string } | { is: "steps"; steps: Step[] };

const back = <a class="button past-back" href="#/">Back to now</a>;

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
    <header class="past-bar">
      <div class="past-row"><b class="past-mark">Replay</b><span class="past-files">{back}</span></div>
      <p>{shown.is === "loading" ? "Loading…" : shown.text}</p>
    </header>
  );
}

const when = (iso: string): string => new Date(iso).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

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
  useEffect(() => {
    if (view !== "clean") return;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") setView("controls");
      else if (event.key === " ") toggle();
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const at = steps[index]!.at;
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
          <b class="past-mark">Replay</b>
          <time class="num" dateTime={at}>{when(at)}</time>
          <span class="past-said">{said.slice(0, 2).map((line) => <span key={line}>{line}</span>)}</span>
        </p>
      </main>
    );
  }
  return (
    <>
      <header class="past-bar">
        <div class="past-row">
          <b class="past-mark">The past</b>
          <time class="past-time num" dateTime={at}>{when(at)}</time>
          <span class="past-files">{back}</span>
        </div>
        <div class="past-row">
          <button type="button" disabled={index === 0} onClick={() => step(-1)}>Back</button>
          <button type="button" class="primary past-play" onClick={toggle}>{playing ? "Pause" : "Play"}</button>
          <button type="button" disabled={index === last} onClick={() => step(1)}>Forward</button>
          <span class="past-count num">Change {index + 1} of {steps.length}</span>
          <button type="button" title="Only the board, without names, for recording the screen. Space plays and pauses, Esc brings this back." onClick={() => setView("clean")}>Clean view</button>
        </div>
        <p class="past-said">{said[0] ?? ""}</p>
        <p class="past-note">Rebuilt from the Items on the meta branch: what only Scope Soup's own store knew then, such as the agents at work, is not shown.</p>
      </header>
      <main>{board ?? <p class="empty">Loading…</p>}</main>
    </>
  );
}
