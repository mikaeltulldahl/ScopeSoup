// The Usage page, from /api/usage. For the account (#384): how full each usage window is now (a bar by project, with the
// forecast and the draggable budget marker), a line plot per window of how full it got over the span by project, and who used how
// much. Then this project's part: what runs now, "N of M at once", and its use by role. Inline SVG and CSS only; the maths (plot
// points, forecast line, ticks, stacking) is in src/core/usage.ts.

import { useEffect, useState } from "preact/hooks";
import type { AllowanceView, UsagePageWindow, UsageView } from "./api.ts";
import type { PacingView } from "../../src/core/views.ts";
import type { ConfigView } from "./api.ts";
import { fetchConfig, fetchUsage, postConfig, useView } from "./api.ts";
import { clockTime, span as spanWords } from "./format.ts";
import { budgetAtPointer, budgetStepped, expectedAtReset, paceInView, resetMarks, shareShort, snapBudget, stackPlot, timeTicks, usageBar, usageParts, WINDOW_MS } from "../../src/core/usage.ts";
import type { UsageKey, UsagePlotKey } from "../../src/core/usage.ts";

/** This project's roles, as the server splits its use; the allowance's bar is by role too. */
const ROLES: UsageKey[] = ["outside", "implement", "review", "triage"];
const STACK: UsagePlotKey[] = ["earlier", ...ROLES];
const COLOR: Record<UsagePlotKey, string> = {
  earlier: "var(--line)",
  implement: "var(--use-implement)",
  review: "var(--use-review)",
  triage: "var(--use-triage)",
  outside: "var(--use-outside)",
};
const LABEL: Record<UsagePlotKey, string> = { earlier: "Before the readings", implement: "Implement", review: "Review", triage: "Triage", outside: "Outside Scope Soup" };
const OWN_ROLES = ["implement", "review", "triage"] as const;

/** A part of the account's use: on the bars, in the plot and in the table. */
interface Part {
  key: string;
  label: string;
  /** The plot's direct labels are short: the table spells them out. */
  short: string;
  color: string;
}

/** This project's use, all roles together, among the account's parts. */
const HERE = "here";
/** The other projects' colours, in turn. */
const OTHER_COLORS = ["var(--use-review)", "var(--use-triage)", "var(--moving)", "var(--yours)", "var(--use-implement)"];

/**
 * The account's parts, left to right on the bars, bottom to top in the plot, top to bottom in the table: what was used before the
 * readings, outside Scope Soup (a person, or another machine), this project, then the other projects on this machine by name.
 */
function accountParts(view: UsageView): Part[] {
  const name = view.project ?? "This project";
  return [
    { key: "earlier", label: LABEL.earlier, short: "Earlier", color: COLOR.earlier },
    { key: "outside", label: LABEL.outside, short: "Outside", color: COLOR.outside },
    { key: HERE, label: `${name} (this project)`, short: name, color: "var(--accent)" },
    ...(view.projects ?? []).map((project, index) => ({ key: project.who, label: project.name, short: project.name, color: OTHER_COLORS[index % OTHER_COLORS.length]! })),
  ];
}

/** Per part as the server gives them (this project by role), with this project's roles added up under `HERE`. */
function byProject(values: Partial<Record<string, number>>): Partial<Record<string, number>> {
  const out: Partial<Record<string, number>> = {};
  for (const [key, value] of Object.entries(values)) {
    const at = (OWN_ROLES as readonly string[]).includes(key) ? HERE : key;
    out[at] = (out[at] ?? 0) + (value ?? 0);
  }
  return out;
}
const SPANS = [
  { id: "5h", label: "5 hours" },
  { id: "1d", label: "1 day" },
  { id: "7d", label: "week" },
  { id: "30d", label: "30 days" },
];
const METHOD = { session: "one session ran", runtime: "split by run time", tokens: "split by tokens", outside: "outside Scope Soup" } as const;
const TITLE = { five_hour: "5-hour window", seven_day: "Weekly window" } as const;

const pct = shareShort;

/** An element and its width in CSS pixels, kept up to date: the `ref` to give it, the element, the width. It may be drawn later than its component (a first reading). */
function useWidth(): [(element: HTMLDivElement | null) => void, HTMLDivElement | null, number] {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!element) return;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [setElement, element, width];
}

/** The configuration as the Settings page saves it, so a shared setting is saved for every machine and History says who changed it. */
interface Saver {
  view: ConfigView | null;
  busy: boolean;
  error: string | null;
  note: string | null;
  save: (name: "maxParallelSessions" | "budgetFiveHour" | "budgetSevenDay", value: number | null) => Promise<boolean>;
}

function useSaver(onSaved: () => void): Saver {
  const [view, setView] = useState<ConfigView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    // A failed fetch is tried again: without the configuration the marker cannot be dragged.
    let stopped = false;
    let timer: number | undefined;
    const load = () => fetchConfig().then((next) => !stopped && setView(next), () => {
      if (!stopped) timer = window.setTimeout(load, 5000);
    });
    void load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, []);
  const save = (name: "maxParallelSessions" | "budgetFiveHour" | "budgetSevenDay", value: number | null) => {
    setBusy(true);
    setError(null);
    setNote(null);
    return postConfig({ settings: { [name]: { value } } }).then(
      (next) => {
        setView(next);
        setNote(next.shared ?? "Saved.");
        setBusy(false);
        onSaved();
        return true;
      },
      (problem: unknown) => {
        setError(problem instanceof Error ? problem.message : String(problem));
        setBusy(false);
        return false;
      },
    );
  };
  return { view, busy, error, note, save };
}

/** What the colours of the meters' bars mean; the same colours draw the plots below. */
function Legend({ parts }: { parts: Part[] }) {
  return (
    <ul class="usage-legend" aria-label="Colours of the bars">
      {parts.map((part) => (
        <li key={part.key}>
          <span class="usage-dot" style={{ background: part.color }} />{" "}
          {part.key === "earlier" ? "Used before the readings began" : part.key === "outside" ? "Used outside Scope Soup: by a person, or on another machine" : `Used by ${part.label}`}
        </li>
      ))}
      <li><span class="usage-dot usage-dot-forecast" /> Forecast up to the reset</li>
      <li><span class="usage-dot usage-dot-forecast warn" /> Forecast past the budget</li>
      <li><span class="usage-dot usage-dot-reserve" /> Past the budget: kept for you, nothing starts into it (drag the marker; the pace line follows)</li>
    </ul>
  );
}

const ROLE_WORDS = { triage: "triage", implement: "implementing", review: "review" } as const;

/** What runs now by role, the cap in use and why, and why new starts wait (#223), as the last tick left it. */
function PacingNow({ pacing }: { pacing: PacingView }) {
  const running = (Object.keys(ROLE_WORDS) as (keyof typeof ROLE_WORDS)[]).filter((role) => pacing.running[role] > 0).map((role) => `${pacing.running[role]} ${ROLE_WORDS[role]}`);
  const total = pacing.running.triage + pacing.running.implement + pacing.running.review;
  return (
    <div class="usage-pacing-now" role="status">
      <p>
        <b>Running now:</b> {running.length > 0 ? running.join(", ") : "nothing"}.{" "}
        <b>{pacing.cap} of {pacing.ceiling} at once</b>
        {pacing.cap < pacing.ceiling ? `: more would go past the pace line (${pacing.why})` : ""}.
        {total > pacing.cap && " More run than the pace allows now: no new one starts until the window catches up."}
      </p>
      <p class="muted">
        {pacing.waiting === 1 ? "1 thing waits" : `${pacing.waiting} things wait`} for you; new triage waits from {pacing.caps.triage}, new work from {pacing.caps.work}.
      </p>
      {pacing.retriage && (
        <p class="muted">
          Triage again in To do took {Math.round(pacing.retriage.used * 100)} % of what Scope Soup used in the last week; its share is {Math.round(pacing.retriage.share * 100)} %.
        </p>
      )}
      {pacing.waits.map((wait) => <p key={wait} class="notice">{wait[0]!.toUpperCase() + wait.slice(1)}.</p>)}
    </div>
  );
}

/** The ceiling slider next to the meters; the budget is the marker on each meter. */
function Pacing({ saver, pacing }: { saver: Saver; pacing?: PacingView }) {
  const [draft, setDraft] = useState<number | null>(null);
  const { view, busy, error, note } = saver;
  if (!view || !view.present || !view.config) return pacing ? <PacingNow pacing={pacing} /> : null;
  const parallel = draft ?? view.config.settings.maxParallelSessions.value;
  return (
    <div class="usage-pacing">
      {pacing && <PacingNow pacing={pacing} />}
      <label>
        <b>At most</b>
        <input
          type="range" min={1} max={Math.max(8, parallel)} step={1} value={parallel} disabled={busy}
          onInput={(event) => setDraft(Number((event.target as HTMLInputElement).value))}
          onChange={(event) => void saver.save("maxParallelSessions", Number((event.target as HTMLInputElement).value)).then(() => setDraft(null))}
        />
        <span>{parallel} at once, of every role: Scope Soup paces below it</span>
      </label>
      {error && <p class="notice notice-bad" role="alert">{error}</p>}
      {note && !error && <p class="muted" role="status">{note}</p>}
    </div>
  );
}

/** The setting that holds each window's budget. */
const BUDGET_SETTING = { five_hour: "budgetFiveHour", seven_day: "budgetSevenDay" } as const;

/** The budget marker is dragged only when the configuration is there and the level is at least 1. */
function canDrag(view: ConfigView | null): boolean {
  return !!view && view.present && !!view.config && view.config.level >= 1;
}

/** The budget being dragged (or saved and not yet reloaded), and for which window. */
interface Picked {
  kind: UsagePageWindow["kind"];
  /** The budget, or `null` for no cap. */
  value: number | null;
  /** The pointer still holds the marker; a reload of the page's data then leaves it alone. */
  dragging: boolean;
}

const HINT_KEY = "scopesoup.usageReserveHint";

/** Whether the one-time "drag to change" hint is still to show, and how to dismiss it for good (kept in localStorage; the page works without it). */
function useHint(): [boolean, () => void] {
  const [show, setShow] = useState(() => {
    try {
      return localStorage.getItem(HINT_KEY) === null;
    } catch {
      return true;
    }
  });
  const dismiss = () => {
    setShow(false);
    try {
      localStorage.setItem(HINT_KEY, "1");
    } catch {
      // Not remembered: the hint comes back next time.
    }
  };
  return [show, dismiss];
}

/** Room a label needs on the bar, in pixels, by its length. */
const labelWidth = (text: string) => text.length * 7 + 8;

function Meter({ window, parts, now, saver, picked, pick, hint, dismissHint }: { window: UsagePageWindow; parts: Part[]; now: number; saver: Saver; picked: Picked | null; pick: (picked: Picked | null) => void; hint: boolean; dismissHint: () => void }) {
  const [trackRef, track, width] = useWidth();
  const current = window.current;
  const draggable = canDrag(saver.view);
  const pickedHere = picked?.kind === window.kind ? picked : null;
  // While the marker is dragged (or its saving is on its way) it shows the picked budget. The bar is the window, 0 to 100 %: a budget
  // above 100 % sits at its end (the arrow keys reach it). With no cap the marker sits at the far end and reads "No cap";
  // dragging it to the far end sets no cap, and dragging it back down sets a budget again.
  const shown = pickedHere ? pickedHere.value : window.budget;
  const noCap = shown === null;
  const budget = typeof shown === "number" ? shown : undefined;
  const limit = noCap ? (draggable ? 1 : undefined) : budget === undefined ? undefined : Math.min(1, budget);
  if (!current) {
    return (
      <div class="usage-meter">
        <div class="usage-meter-head"><b>{TITLE[window.kind]}</b></div>
        <p class="empty">No reading yet.</p>
      </div>
    );
  }
  const used = Math.min(1, current.utilization);
  const resetsIn = Date.parse(current.resetsAt) - now;
  const last = window.plot.points.at(-1);
  const bar = usageBar(byProject(last?.parts ?? {}), current.utilization, parts.map((part) => part.key), limit, expectedAtReset(current.utilization, current.forecast));
  const partOf = (key: string) => parts.find((part) => part.key === key) ?? parts[0]!;
  const percent = (share: number) => `${(share * 100).toFixed(2)}%`;
  const place = (span: { from: number; to: number }) => ({ left: percent(span.from), width: percent(span.to - span.from) });
  const move = (event: PointerEvent) => {
    const box = track?.getBoundingClientRect();
    if (!box || !draggable || box.width <= 0) return;
    pick({ kind: window.kind, value: budgetAtPointer((event.clientX - box.left) / box.width), dragging: true });
  };
  const drop = (event: PointerEvent) => {
    (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
    const name = BUDGET_SETTING[window.kind];
    // The budgets are the machine's (#384): the configuration view carries them beside the project's settings.
    const saved = saver.view?.present ? saver.view.budgets?.[window.kind] : undefined;
    if (!pickedHere || pickedHere.value === saved) return pick(null);
    const value = pickedHere.value;
    pick({ kind: window.kind, value, dragging: false });
    void saver.save(name, value).then((ok) => {
      if (!ok) pick(null);
    });
  };
  const warnNow = !noCap && limit !== undefined && used >= limit;
  // The pace line's value now: the budget times the share of the window gone, the number the Overview gives when it says nothing starts.
  const gone = Math.min(1, Math.max(0, 1 - resetsIn / WINDOW_MS[window.kind]));
  const paceNow = budget === undefined || current.reset ? undefined : Math.min(1, budget * gone);
  const paceText = paceNow === undefined ? "" : `pace now ${Math.round(paceNow * 100)} %: nothing new starts above it`;
  // Labels under the bar: the used share at the end of the used part; the forecast's end under the bar, on a second row when the two would meet.
  const usedText = pct(used);
  const reach = bar.forecast.at(-1)?.to;
  const full = current.forecast?.outcome === "used_up";
  const forecastText = reach === undefined ? undefined : full ? `full ${current.forecast?.at ? clockTime(current.forecast.at, now) : "before the reset"}` : `→ ${pct(reach)} at the reset`;
  const forecastWarn = full || bar.forecast.some((segment) => segment.warn);
  const usedLeft = Math.min(Math.max(used * width, labelWidth(usedText) / 2), width - labelWidth(usedText) / 2);
  const forecastRight = Math.max(reach === undefined ? 0 : reach * width, forecastText ? labelWidth(forecastText) : 0);
  const forecastLow = forecastText !== undefined && forecastRight - labelWidth(forecastText) < usedLeft + labelWidth(usedText) / 2 + 6;
  const reserveText = budget === undefined ? "" : `Budget ${Math.round(budget * 100)} %${budget > 1 ? ": faster than the window lasts" : ""}`;
  const markerText = noCap ? "No cap" : reserveText;
  const reserveFlip = limit !== undefined && limit * width < labelWidth(markerText) + 30;
  return (
    <div class="usage-meter">
      <div class="usage-meter-head">
        <b>{TITLE[window.kind]}</b>
        {noCap && <span class="muted" title="Scope Soup never holds a session back for this window; it runs until the window is full. Drag the marker back down to set a budget.">No cap</span>}
        {paceNow !== undefined && <span class="muted" title={paceText}>pace now {Math.round(paceNow * 100)} %</span>}
        <span class="muted" title={`Resets ${clockTime(current.resetsAt, now)}`}>{current.reset ? `reset ${clockTime(current.resetsAt, now)}` : `resets in ${spanWords(resetsIn)}`}</span>
      </div>
      <div class={`usage-bar${forecastLow ? " two-rows" : ""}`} ref={trackRef}>
        <div class="usage-track" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(used * 100)} aria-label={`${TITLE[window.kind]} used`}>
          {bar.reserve && <div class="usage-track-reserve" style={place(bar.reserve)} />}
          {bar.used.map((segment) => (
            <div key={segment.key} class="usage-seg" style={{ ...place(segment), background: partOf(segment.key).color }} title={`${partOf(segment.key).label} ${pct(segment.to - segment.from)}`} />
          ))}
          {bar.forecast.map((segment) => (
            <div key={segment.from} class={`usage-seg usage-seg-forecast${segment.warn ? " warn" : ""}`} style={place(segment)} title={segment.warn ? "Forecast: past the budget" : "Forecast up to the reset"} />
          ))}
        </div>
        <span class={`usage-used-out${warnNow ? " warn" : ""}`} style={{ left: `${usedLeft}px` }}>{usedText}</span>
        {forecastText !== undefined && reach !== undefined && (
          <span class={`usage-fc-label${forecastWarn ? " warn" : ""}${forecastLow ? " low" : ""}`} style={{ left: `${forecastRight}px` }}>{forecastText}</span>
        )}
        {paceNow !== undefined && <div class="usage-pace-now" style={{ left: percent(paceNow) }} title={paceText}><span /></div>}
        {limit !== undefined && (
          draggable ? (
            <div
              class={`usage-thumb${pickedHere?.dragging ? " dragging" : ""}${saver.busy ? " busy" : ""}`} style={{ left: percent(limit) }}
              role="slider" aria-label={`Budget of the ${TITLE[window.kind]}`} aria-valuemin={0} aria-valuemax={205}
              aria-valuenow={noCap ? 205 : Math.round(snapBudget(budget ?? 0) * 100)} aria-valuetext={noCap ? "No cap" : `Budget ${Math.round((budget ?? 0) * 100)} % of the window's even pace`}
              title={noCap ? "No cap: Scope Soup never holds a session back for this window. Drag the marker down to set a budget." : `Budget: ${Math.round((budget ?? 0) * 100)} % of the window's even pace; the pace line ends there at the reset. Drag to change; to the far end is no cap, and the arrow keys reach 100 to 200 %.`}
              onPointerDown={(event) => {
                if (saver.busy || (event.pointerType === "mouse" && event.button !== 0)) return;
                // No text selection or native drag under the pointer: either would cancel the drag.
                event.preventDefault();
                dismissHint();
                (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
                pick({ kind: window.kind, value: shown === undefined ? 0 : shown, dragging: true });
              }}
              onPointerMove={(event) => pickedHere !== null && (event.buttons & 1) !== 0 && move(event)}
              onPointerUp={drop}
              onPointerCancel={() => pick(null)}
              tabIndex={0}
              onKeyDown={(event) => {
                // Arrow keys step 5 % up to 200 %, then no cap; End is no cap.
                const steps: Record<string, number> = { ArrowRight: 0.05, ArrowUp: 0.05, ArrowLeft: -0.05, ArrowDown: -0.05, PageUp: 0.25, PageDown: -0.25, Home: -2, End: 3 };
                const step = steps[event.key];
                if (step === undefined || saver.busy) return;
                event.preventDefault();
                dismissHint();
                const value = budgetStepped(shown ?? 0, step);
                pick({ kind: window.kind, value, dragging: false });
                void saver.save(BUDGET_SETTING[window.kind], value).then((ok) => {
                  if (!ok) pick(null);
                });
              }}
            ><i class="usage-knob" /><span /></div>
          ) : (
            <div class="usage-thumb fixed" style={{ left: percent(limit) }} title={`Budget: ${Math.round((budget ?? 0) * 100)} % of the window's even pace`}><span /></div>
          )
        )}
        {limit !== undefined && (
          <span class={`usage-reserve-label${reserveFlip ? " flip" : ""}`} style={{ left: percent(limit) }}>
            {markerText}
            {draggable && hint && <em> · drag to change</em>}
          </span>
        )}
      </div>
      {current.reset && <p class="muted">0 % used by Scope Soup since the reset. A new window starts with the next session; use outside Scope Soup is not known until the next reading.</p>}
    </div>
  );
}

interface Label {
  y: number;
  text: string;
  color?: string;
  dashed?: boolean;
}

/** Moves labels apart so none overlaps the next, keeping them inside [top, bottom]. */
function spread(labels: Label[], gap: number, top: number, bottom: number): Label[] {
  const sorted = [...labels].sort((a, b) => a.y - b.y);
  for (let i = 0; i < sorted.length; i++) sorted[i]!.y = Math.max(sorted[i]!.y, i === 0 ? top : sorted[i - 1]!.y + gap);
  for (let i = sorted.length - 1; i >= 0; i--) sorted[i]!.y = Math.min(sorted[i]!.y, i === sorted.length - 1 ? bottom : sorted[i + 1]!.y - gap);
  return sorted;
}

const H = 190;
const M = { top: 18, right: 96, bottom: 24, left: 42 };

function Plot({ window, parts, from, to }: { window: UsagePageWindow; parts: Part[]; from: number; to: number }) {
  const [ref, , width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const plot = { ...window.plot, points: window.plot.points.map((point) => ({ ...point, parts: byProject(point.parts) })) };
  const partOf = (key: string) => parts.find((part) => part.key === key) ?? parts[0]!;
  const line = window.forecastLine;
  // Room after now for the forecast, up to half the span; a reset further away is cut off at the edge.
  const resetAt = line.length > 0 ? Date.parse(line[line.length - 1]!.at) : to;
  const end = Math.max(to, Math.min(resetAt, to + (to - from) / 2));
  const inner = Math.max(10, width - M.left - M.right);
  const x = (ms: number) => M.left + ((ms - from) / (end - from)) * inner;
  const y = (share: number) => M.top + (1 - Math.min(1.05, share)) * (H - M.top - M.bottom);
  const times = plot.points.map((point) => Date.parse(point.at));
  const bands = stackPlot(plot.points, parts.map((part) => part.key));
  const first = plot.firstAt ? Math.max(from, Date.parse(plot.firstAt)) : to;
  const budget = window.budget;
  // The stop at the budget, drawn while it is under a full window; none with no cap.
  const limit = budget === undefined || budget === null || budget >= 1 ? undefined : budget;
  const ticks = width > 0 ? timeTicks(from, end, Math.max(2, Math.floor(inner / 72)), (ms) => -new Date(ms).getTimezoneOffset() * 60_000) : [];
  const total = (index: number) => bands.at(-1)?.hi[index] ?? 0;
  // Each reset in the plot (those passed, and the coming one if it is in view), and per window in view a pace line from 0 at its
  // start to the budget at its reset, also when the reset is past the plot's edge (the clip cuts it there).
  const allResets = [...plot.resets, ...(window.current ? [window.current.resetsAt] : [])];
  const resets = resetMarks(allResets, from, end);
  // With no cap there is no pace line.
  const pace = budget === null ? [] : paceInView(allResets, from, end, WINDOW_MS[window.kind], budget ?? 1);

  // Direct labels at the right: each band at its middle now, and the forecast at its end.
  const last = plot.points.length - 1;
  const labels: Label[] = last < 0 ? [] : bands.filter((band) => band.hi[last]! - band.lo[last]! > 0.001).map((band) => ({ y: y((band.lo[last]! + band.hi[last]!) / 2), text: partOf(band.key).short, color: partOf(band.key).color }));
  let forecastEnd: number | undefined;
  if (line.length > 1) {
    // The forecast's level at the plot's edge: at its end, or where the edge cuts it.
    for (let i = 1; i < line.length; i++) {
      const a = Date.parse(line[i - 1]!.at);
      const b = Date.parse(line[i]!.at);
      if (end <= b || i === line.length - 1) {
        const share = b > a ? Math.min(1, Math.max(0, (Math.min(end, b) - a) / (b - a))) : 1;
        forecastEnd = line[i - 1]!.value + (line[i]!.value - line[i - 1]!.value) * share;
        break;
      }
    }
    if (forecastEnd !== undefined) labels.push({ y: y(forecastEnd), text: "Forecast", dashed: true });
  }
  const placed = spread(labels, 14, M.top + 4, H - M.bottom);

  const onMove = (event: MouseEvent) => {
    const box = (event.currentTarget as SVGSVGElement).getBoundingClientRect();
    const at = from + ((event.clientX - box.left - M.left) / inner) * (end - from);
    if (times.length === 0 || at < first || at > to) return setHover(null);
    let best = 0;
    for (let i = 1; i < times.length; i++) if (Math.abs(times[i]! - at) < Math.abs(times[best]! - at)) best = i;
    setHover(best);
  };
  const hovered = hover === null ? undefined : plot.points[hover];

  return (
    <div class="usage-plot" ref={ref}>
      {width > 0 && (
        <svg width={width} height={H} role="img" aria-label={`How full the ${TITLE[window.kind]} got over time, by who used it`} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          <defs>
            <clipPath id={`clip-${window.kind}`}>
              <rect x={M.left} y={0} width={inner} height={H} />
            </clipPath>
          </defs>
          {[0, 0.25, 0.5, 0.75, 1].map((share) => (
            <g key={share}>
              <line class="usage-grid" x1={M.left} x2={M.left + inner} y1={y(share)} y2={y(share)} />
              <text class="usage-tick" x={M.left - 6} y={y(share) + 4} text-anchor="end">{share * 100} %</text>
            </g>
          ))}
          {ticks.map((tick) => (
            <g key={tick.at}>
              <line class="usage-grid" x1={x(tick.at)} x2={x(tick.at)} y1={M.top} y2={H - M.bottom} />
              <text class="usage-tick" x={x(tick.at)} y={H - 6} text-anchor="middle">{tick.label}</text>
            </g>
          ))}
          {first > from && (
            <g>
              <rect class="usage-none" x={x(from)} y={M.top} width={Math.max(0, x(first) - x(from))} height={H - M.top - M.bottom} />
              {x(first) - x(from) > 70 && (
                <text class="usage-tick" x={(x(from) + x(first)) / 2} y={(M.top + H - M.bottom) / 2} text-anchor="middle">no readings</text>
              )}
            </g>
          )}
          <g clip-path={`url(#clip-${window.kind})`}>
            {bands.map((band) => {
              const top = times.map((at, i) => `${x(at).toFixed(1)},${y(band.hi[i]!).toFixed(1)}`);
              const bottom = times.map((at, i) => `${x(at).toFixed(1)},${y(band.lo[i]!).toFixed(1)}`).reverse();
              return <polygon key={band.key} class={`usage-band${band.key === "earlier" ? " earlier" : ""}`} points={[...top, ...bottom].join(" ")} fill={partOf(band.key).color} />;
            })}
            {times.length > 0 && <polyline class={`usage-total${times.length > inner / 3 ? " dense" : ""}`} points={times.map((at, i) => `${x(at).toFixed(1)},${y(total(i)).toFixed(1)}`).join(" ")} />}
            {pace.map((segment) => (
              <line key={segment.to} class="usage-pace" x1={x(segment.from)} y1={y(0)} x2={x(segment.to)} y2={y(segment.level)} />
            ))}
            {line.length > 1 && <polyline class="usage-forecast" points={line.map((point) => `${x(Date.parse(point.at)).toFixed(1)},${y(point.value).toFixed(1)}`).join(" ")} />}
          </g>
          {resets.map((reset) => (
            <g key={reset}>
              <line class="usage-reset" x1={x(reset)} x2={x(reset)} y1={M.top} y2={H - M.bottom} />
              <line class="usage-reset-hit" x1={x(reset)} x2={x(reset)} y1={M.top} y2={H - M.bottom}>
                <title>{`${TITLE[window.kind]} resets ${clockTime(new Date(reset).toISOString(), to)}`}</title>
              </line>
            </g>
          ))}
          {limit !== undefined && (
            <g>
              <line class="usage-reserve" x1={M.left} x2={M.left + inner} y1={y(limit)} y2={y(limit)} />
              <text class="usage-tick usage-reserve-text" x={M.left + 4} y={y(limit) - 4}>Budget: nothing starts from {pct(limit)}</text>
            </g>
          )}
          {end > to && (
            <g>
              <line class="usage-now" x1={x(to)} x2={x(to)} y1={M.top - 4} y2={H - M.bottom} />
              <text class="usage-tick" x={x(to)} y={M.top - 7} text-anchor="middle">now</text>
            </g>
          )}
          {placed.map((label) => (
            <g key={label.text}>
              {label.dashed ? (
                <line class="usage-forecast" x1={M.left + inner + 6} x2={M.left + inner + 16} y1={label.y} y2={label.y} />
              ) : (
                <rect x={M.left + inner + 6} y={label.y - 5} width={10} height={10} rx={2} fill={label.color} />
              )}
              <text class="usage-label" x={M.left + inner + 20} y={label.y + 4}>{label.text}</text>
            </g>
          ))}
          {hovered && hover !== null && (
            <line class="usage-cross" x1={x(times[hover]!)} x2={x(times[hover]!)} y1={M.top} y2={H - M.bottom} />
          )}
        </svg>
      )}
      {hovered && hover !== null && (
        <div class="usage-tip" style={{ left: `${Math.min(width - 190, Math.max(0, x(times[hover]!) + 10))}px` }}>
          <b>{clockTime(hovered.at, to)}</b>: {pct(total(hover))} full
          {parts.filter((part) => hovered.parts[part.key]).map((part) => (
            <div key={part.key}>
              <span class="usage-dot" style={{ background: part.color }} /> {part.label} {pct(hovered.parts[part.key]!)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function WindowBlock({ window, view, parts: all }: { window: UsagePageWindow; view: UsageView; parts: Part[] }) {
  const shares = byProject(window.shares);
  const counts = byProject(window.sessions);
  // Every part with any use (a haiku session beside a person's own opus sessions can get well under 0.1 %), and every project whose
  // sessions ran, so both windows count the same sessions. None when the window did not rise.
  const rows = window.total > 0 ? all.filter((part) => part.key !== "earlier" && ((shares[part.key] ?? 0) > 0 || (counts[part.key] ?? 0) > 0)) : [];
  const methods = (Object.keys(METHOD) as (keyof typeof METHOD)[]).filter((method) => window.methods[method] > 0);
  const parts = usageParts({ ...window, shares }, rows.map((part) => part.key));
  const sessions = rows.reduce((sum, part) => sum + (part.key === "outside" ? 0 : counts[part.key] ?? 0), 0);
  return (
    <section class="panel usage-window">
      <h3>{TITLE[window.kind]}</h3>
      <Plot window={window} parts={all} from={Date.parse(view.from)} to={Date.parse(view.to)} />
      <h4>Who used it</h4>
      <p class="muted">What the readings in this span rose by. The status line's figure is the account's whole window, use before the span or the readings included, so the two need not add up.</p>
      {rows.length === 0 ? (
        <p class="empty">{window.readings < 2 ? "Too few readings in this span." : "No use in this span."}</p>
      ) : (
        <table class="usage-table">
          <thead>
            <tr>
              <th scope="col">Who</th>
              <th scope="col" class="num">{parts.several ? "Of all use" : "Of the window"}</th>
              <th scope="col" class="num">Sessions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((part) => (
              <tr key={part.key}>
                <th scope="row">
                  <span class="usage-dot" style={{ background: part.color }} /> {part.label}
                </th>
                <td class="num">{parts.several ? `${parts.percents[part.key]} %` : pct(shares[part.key] ?? 0)}</td>
                <td class="num">{part.key === "outside" ? "" : counts[part.key] ?? 0}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">In all</th>
              <td class="num">{parts.several ? "100 %" : pct(window.total)}</td>
              <td class="num">{sessions}</td>
            </tr>
          </tfoot>
        </table>
      )}
      {parts.several && rows.length > 0 && <p class="muted">{parts.windows === 1 ? "About 1 window's worth in all." : `About ${parts.windows} windows' worth in all.`}</p>}
      <details class="usage-how">
        <summary>How this is counted</summary>
        <p>
          Between two readings the rise of the window is shared by the tokens every Claude Code session on this machine used then, read from Claude Code's own logs: each
          Scope Soup session, of any project here, gets its tokens' share, and every other session's share counts as outside Scope Soup, as does a rise with no tokens on this
          machine (claude.ai, another machine on the same account). A short session on a small model beside a person's own sessions may get well under 0.1 %. Where the logs
          cannot tell, the rise is given to whoever ran then: one session gets it all, several share it by run time, or by tokens when every one of them has a token count,
          and use while no session of any project ran is outside Scope Soup. After a reset, what is read counts from the reset.
          {" "}Over several windows the shares are of all use in the span.
        </p>
        {methods.length > 0 && (
          <p>
            In this span: {methods.map((method) => `${METHOD[method]} ${pct(window.methods[method] / window.total)}`).join(", ")}.
          </p>
        )}
        <p>
          The sessions counted are all that ran in this span and draw on the windows, also while this window did not rise: {view.sessions} of this
          project, {view.withTokens} of them with token counts.
        </p>
      </details>
    </section>
  );
}

/** This project's part (#384): what runs now and "N of M at once", and its use in the span by role, of each window. */
function OwnPart({ view, saver }: { view: UsageView; saver: Saver }) {
  const several = view.windows.some((window) => usageParts(window, OWN_ROLES).several);
  // The sessions that ran are the same for every window. With no use in any window there is no table, only the count.
  const counts = view.windows[0]?.sessions;
  const rose = view.windows.some((window) => OWN_ROLES.some((role) => window.shares[role] > 0));
  const used = rose ? OWN_ROLES.filter((role) => (counts?.[role] ?? 0) > 0 || view.windows.some((window) => window.shares[role] > 0)) : [];
  return (
    <section class="panel usage-own">
      <h3>{view.project ? `${view.project}: this project` : "This project"}</h3>
      <Pacing saver={saver} pacing={view.pacing} />
      <h4>By role, in this span</h4>
      {used.length === 0 ? (
        <p class="empty">{view.sessions === 0 ? "No session of this project that draws on these windows ran in this span." : `${view.sessions} session${view.sessions === 1 ? "" : "s"} of this project ran in this span; no window rose between the readings while they ran.`}</p>
      ) : (
        <table class="usage-table">
          <thead>
            <tr>
              <th scope="col">Role</th>
              {view.windows.map((window) => <th key={window.kind} scope="col" class="num">{TITLE[window.kind]}</th>)}
              <th scope="col" class="num">Sessions</th>
            </tr>
          </thead>
          <tbody>
            {used.map((role) => (
              <tr key={role}>
                <th scope="row">{LABEL[role]}</th>
                {view.windows.map((window) => {
                  const parts = usageParts(window, [role]);
                  return <td key={window.kind} class="num">{pct(parts.several ? window.shares[role] / window.total : window.shares[role])}</td>;
                })}
                <td class="num">{counts?.[role] ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {several && <p class="muted">Where a window reset in the span, a role's share is of all use in the span, as in that window's "Who used it" below; else it is of the window.</p>}
    </section>
  );
}

const requests = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(1)}`;

/** A provider with no window: the month's use against the plan's allowance, by role. */
function AllowanceSection({ plan, now }: { plan: AllowanceView; now: number }) {
  const [trackRef, , width] = useWidth();
  const allowance = plan.allowance;
  const limit = allowance === undefined ? undefined : 1 - plan.reserve;
  const used = allowance === undefined ? 0 : Math.min(1, plan.used / allowance);
  const parts = Object.fromEntries(ROLES.filter((key) => key !== "outside").map((key) => [key, allowance ? plan.byRole[key as keyof AllowanceView["byRole"]].used / allowance : 0]));
  const bar = usageBar(parts, used, STACK, limit, undefined);
  const percent = (share: number) => `${(share * 100).toFixed(2)}%`;
  const place = (span: { from: number; to: number }) => ({ left: percent(span.from), width: percent(span.to - span.from) });
  const rows = ROLES.filter((key): key is "implement" | "review" | "triage" => key !== "outside" && plan.byRole[key].sessions > 0);
  const resetsIn = Date.parse(plan.resetsAt) - now;
  const usedText = `${requests(plan.used)} of ${allowance}`;
  const usedLeft = Math.min(Math.max(used * width, labelWidth(usedText) / 2), width - labelWidth(usedText) / 2);
  const warnNow = limit !== undefined && used >= limit;
  return (
    <>
      <div class="panel">
        <div class="usage-meter">
          <div class="usage-meter-head">
            <b>Used this month</b>
            <span class="muted" title={`Resets ${clockTime(plan.resetsAt, now)}`}>resets in {spanWords(Math.max(0, resetsIn))}</span>
          </div>
          {allowance === undefined ? (
            <p class="empty">{requests(plan.used)} {plan.unit} used this month. {plan.label} reports no limit: set <code>{plan.setting}</code> in this machine's configuration file (and the reset day beside it) to see the meter and to pace {plan.label} sessions.</p>
          ) : (
            <div class="usage-bar" ref={trackRef}>
              <div class="usage-track" role="meter" aria-valuemin={0} aria-valuemax={allowance} aria-valuenow={Math.round(plan.used)} aria-label="Used this month">
                {bar.reserve && <div class="usage-track-reserve" style={place(bar.reserve)} />}
                {bar.used.map((segment) => (
                  <div key={segment.key} class="usage-seg" style={{ ...place(segment), background: COLOR[segment.key as UsagePlotKey] }} title={`${LABEL[segment.key as UsagePlotKey]} ${requests(Math.round(((segment.to - segment.from) * allowance) * 10) / 10)} ${plan.unit}`} />
                ))}
              </div>
              <span class={`usage-used-out${warnNow ? " warn" : ""}`} style={{ left: `${usedLeft}px` }}>{usedText}</span>
              {limit !== undefined && limit < 1 && (
                <>
                  <div class="usage-thumb fixed" style={{ left: percent(limit) }} title={`Reserve: Scope Soup starts no ${plan.label} session from ${requests(Math.round(limit * allowance))} ${plan.unit}`}><span /></div>
                  <span class="usage-reserve-label flip" style={{ left: percent(limit) }}>Reserve {pct(plan.reserve)}</span>
                </>
              )}
            </div>
          )}
        </div>
      </div>
      <section class="panel usage-window">
        <h3>Who used it</h3>
        {rows.length === 0 && !plan.elsewhere ? (
          <p class="empty">No {plan.label} sessions this month.</p>
        ) : (
          <table class="usage-table">
            <thead>
              <tr>
                <th scope="col">Who</th>
                <th scope="col" class="num">{plan.unit}</th>
                <th scope="col" class="num">Sessions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((key) => (
                <tr key={key}>
                  <th scope="row"><span class="usage-dot" style={{ background: COLOR[key] }} /> {LABEL[key]}</th>
                  <td class="num">{requests(plan.byRole[key].used)}</td>
                  <td class="num">{plan.byRole[key].sessions}</td>
                </tr>
              ))}
              {plan.elsewhere ? (
                <tr>
                  <th scope="row">Other projects on this machine</th>
                  <td class="num">{requests(plan.elsewhere)}</td>
                  <td class="num" />
                </tr>
              ) : null}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">In all</th>
                <td class="num">{requests(plan.used)}</td>
                <td class="num">{plan.sessions}</td>
              </tr>
            </tfoot>
          </table>
        )}
        <details class="usage-how">
          <summary>How this is counted</summary>
          <p>
            Each {plan.label} session's result records what it used; the month runs from the reset day (UTC) to the next. 
            Scope Soup starts no {plan.label} session once the month's use reaches the allowance minus the reserve (what the weekly budget leaves of the week: 100 % minus the budget). Claude's readings do not pace {plan.label} roles, and {plan.label}'s use does not pace Claude's.
          </p>
        </details>
      </section>
    </>
  );
}

export function Usage() {
  const [span, setSpan] = useState("7d");
  const { data, error, reload } = useView(() => fetchUsage(span), `usage:${span}`);
  const now = data ? Date.parse(data.now) : Date.now();
  const saver = useSaver(reload);
  // The budget being dragged, or saved and not yet reloaded.
  const [picked, pick] = useState<Picked | null>(null);
  const [hint, dismissHint] = useHint();
  // One tab per provider: Claude's windows, and each provider that counts a monthly allowance, when a role runs on it.
  const [provider, setProvider] = useState("claude");
  const plan = data?.allowances?.find((each) => each.provider === provider);
  const onAllowance = plan !== undefined;
  // New data ends a saved pick, which it now shows; not one being dragged or still saving: the page reloads on every change
  // to the store, and dropping the pick then would end the drag under the pointer.
  useEffect(() => {
    if (data && !saver.busy) pick((current) => (current?.dragging ? current : null));
  }, [data, saver.busy]);
  const parts = data ? accountParts(data) : [];
  return (
    <section class="usage">
      <div class="panel">
        <div class="usage-top">
          <h3>Now, for the account</h3>
          <div class="usage-spans" role="group" aria-label="Span of the plots">
            <span class="muted">Show:</span>
            {SPANS.map((each, index) => (
              <span key={each.id} class="usage-span">
                {index > 0 && <span class="muted" aria-hidden="true">·</span>}
                <button type="button" class={each.id === span ? "primary" : ""} aria-pressed={each.id === span} onClick={() => setSpan(each.id)}>
                  {each.label}
                </button>
              </span>
            ))}
          </div>
        </div>
        {data?.allowances && (
          <div class="usage-spans" role="group" aria-label="Provider">
            <span class="muted">Provider:</span>
            {[{ provider: "claude", label: "Claude" }, ...data.allowances].map((each, index) => (
              <span key={each.provider} class="usage-span">
                {index > 0 && <span class="muted" aria-hidden="true">·</span>}
                <button type="button" class={each.provider === provider ? "primary" : ""} aria-pressed={each.provider === provider} onClick={() => setProvider(each.provider)}>
                  {each.label}
                </button>
              </span>
            ))}
          </div>
        )}
        {error && <p class="notice notice-bad" role="alert">{error}</p>}
        {!data && !error && <p class="empty">Loading…</p>}
        {data && !onAllowance && (
          <div class="usage-meters">
            {data.windows.map((window) => <Meter key={window.kind} window={window} parts={parts} now={now} saver={saver} picked={picked} pick={pick} hint={hint} dismissHint={dismissHint} />)}
          </div>
        )}
        {data && !onAllowance && <Legend parts={parts} />}
      </div>
      {data && plan && <AllowanceSection plan={plan} now={now} />}
      {data && !onAllowance && <OwnPart view={data} saver={saver} />}
      {data && !onAllowance && data.windows.map((window) => <WindowBlock key={window.kind} window={window} view={data} parts={parts} />)}
    </section>
  );
}
