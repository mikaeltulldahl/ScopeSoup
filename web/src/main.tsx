import { h, render } from "preact";
import type { ComponentChildren } from "preact";
import { useCallback, useState } from "preact/hooks";
import { fetchBoard, post, usePerson, useView } from "./api.ts";
import { IN_APP } from "./base.ts";
import { Dialog } from "./Dialog.tsx";
import { PersonPicker } from "./PersonPicker.tsx";
import { FolderButton, ProjectHeader, useProjectTab } from "./ProjectHeader.tsx";
import { checkoutHover } from "./project.ts";
import { ActivityPage, CommitsPage } from "./History.tsx";
import { Usage } from "./Usage.tsx";
import { Item } from "./Item.tsx";
import { ItemList } from "./ItemList.tsx";
import { NewItem } from "./NewItem.tsx";
import { Overview } from "./Overview.tsx";
import { Replay } from "./Replay.tsx";
import { watchActions } from "./lastActed.ts";
import { Queue } from "./Queue.tsx";
import { Settings } from "./Settings.tsx";
import { StopUsing } from "./StopUsing.tsx";
import { BranchProtectionNote, PublicCodeNote, UpgradeNote, VersionFooter } from "./Version.tsx";
import { MachineSetupNote } from "./Connect.tsx";
import { useRoute } from "./route.ts";
import { StatusLine, UnsharedNotice } from "./StatusLine.tsx";
import { Toasts } from "./Pending.tsx";
import { allPaused, pausedSwitches, pausedText, switchesAt, switchPath } from "./switches.ts";
import { mergeLane, queueShown } from "./mergeLane.ts";
import { THEMES, taglineAt } from "./theme.ts";
import { startThemes, useThemeId } from "./useTheme.ts";
import "./styles.css";

/** The item as a dialog over the view it was opened from. Esc, the close button and the backdrop close it. */
function ItemDialog({ closeHref, children }: { closeHref: string; children: ComponentChildren }) {
  const close = useCallback(() => {
    location.hash = closeHref;
  }, [closeHref]);
  return (
    <Dialog label="Item" onClose={close}>
      {children}
    </Dialog>
  );
}

/** Where the New item button sits in the top bar: "after-nav" (after Settings), "before-nav" (between "You are" and the tabs) or "after-project" (before "You are"). */
const NEW_ITEM_AT: "after-nav" | "before-nav" | "after-project" = "before-nav";

function App() {
  const { route: current, below: route, belowHash } = useRoute();
  const { data: board, error, reload } = useView(fetchBoard, "board");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const person = usePerson();
  const themeId = useThemeId();
  const theme = THEMES[themeId];
  useProjectTab(board?.project, themeId);

  const act = (path: Parameters<typeof post>[0]) => {
    setBusy(true);
    post(path)
      .then(() => setFailed(null), (problem: unknown) => setFailed(problem instanceof Error ? problem.message : String(problem)))
      .finally(() => {
        setBusy(false);
        reload();
      });
  };
  const canWrite = board?.canWrite === true;
  const status = board?.status;
  // No level: board only (no project configuration), so there is no orchestrator to start.
  const level = status?.level;
  const switches = { triage: status?.triage ?? "paused", implement: status?.implement ?? "paused", review: status?.review ?? "paused", mergeQueue: status?.mergeQueue ?? "paused" } as const;
  // Stop is pressed once per stop: all four read "stopped" until each is resumed.
  const allStopped = Object.values(switches).every((state) => state === "stopped");
  const pausedList = pausedSwitches(switches, level);
  const anyStopped = Object.values(switches).some((state) => state === "stopped");
  const working = board ? board.status.runners.list.filter((runner) => runner.online && runner.busy).length + board.status.queue.testing : 0;

  // The past has the page to itself: nothing of now is there to press. What waits for its Undo is still sent (Pending.tsx).
  if (current.view === "replay") return <Replay />;

  return (
    <>
      <header class="top">
        {/* In the app its tab bar has the logo, the project's name and who you are. */}
        {!IN_APP && <a class="brand" href="#/" title={taglineAt(theme.words, new Date())}>
          <svg class={`mark${working > 0 ? " active" : ""}`} viewBox="0 0 32 32" role="img" aria-label={working > 0 ? theme.words.statusOn : theme.words.statusOff}>
            {theme.words.logoHover && <title>{theme.words.logoHover}</title>}
            {theme.mark.map((shape, index) => h(shape.tag, { key: index, class: shape.cls, ...shape.attrs }))}
          </svg>
          Scope Soup
        </a>}
        {!IN_APP && board?.project && <ProjectHeader project={board.project} onError={setFailed} onRenamed={reload} />}
        {IN_APP && board?.project?.folders.includes("checkout") && <FolderButton folder="checkout" onError={setFailed} iconOnly title={checkoutHover(board.project)} />}
        {canWrite && NEW_ITEM_AT === "after-project" && <NewItem />}
        {!IN_APP && <PersonPicker known={board?.people ?? []} names={board?.peopleNames} />}
        {canWrite && NEW_ITEM_AT === "before-nav" && <NewItem />}
        <nav aria-label="Views">
          <a href="#/" aria-current={route.view === "overview" ? "page" : undefined}>{theme.words.startPage}</a>
          <a href="#/items" aria-current={route.view === "items" ? "page" : undefined}>{theme.words.itemMany.replace(/^./, (first) => first.toUpperCase())}</a>
          {(!board || queueShown(level, mergeLane(board.lanes.find((lane) => lane.lane === "queued"), board.lanes.find((lane) => lane.lane === "checking"), board.queue).count)) && (
            <a href="#/queue" aria-current={route.view === "queue" ? "page" : undefined}>Merge queue</a>
          )}
          <a href="#/activity" aria-current={route.view === "activity" ? "page" : undefined}>Activity</a>
          <a href="#/commits" aria-current={route.view === "commits" ? "page" : undefined}>Commits</a>
          <a href="#/usage" aria-current={route.view === "usage" ? "page" : undefined}>Usage</a>
          <a class="cog" href="#/settings" title="Settings" aria-label="Settings" aria-current={route.view === "settings" || route.view === "stop" ? "page" : undefined}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </a>
        </nav>
        {canWrite && NEW_ITEM_AT === "after-nav" && <NewItem />}
        <div class="actions">
          <button type="button" disabled={busy} onClick={() => act("/api/refresh")}>Sync now</button>
          {level !== undefined && (
            <button
              type="button"
              id="stop-switch"
              class="stop"
              disabled={busy || allStopped}
              title="The stop switch: pauses triage, implementors, review and the merge queue at once, ends running sessions and cuts off a merge under way before it pushes. Each must be resumed on its lane again."
              onClick={() => act("/api/stop")}
            >
              Stop
            </button>
          )}
        </div>
      </header>
      {/* Whatever is paused is named here, with one button for all of it; the lanes' own buttons stay. */}
      {pausedList.length > 0 && (
        <p class="notice notice-paused" role="status" id="paused-banner">
          {allPaused(switches, level) ? (
            <>
              {anyStopped ? <b>Stopped.</b> : <b>Everything is paused.</b>} {anyStopped ? "Running sessions were ended; nothing new starts." : "Nothing new starts; running sessions finish their step."}
            </>
          ) : (
            <b>{pausedText(pausedList)}</b>
          )}{" "}
          <button type="button" id="resume-all" class="lane-switch primary" disabled={busy} title="Resume every paused switch shown here, as the buttons on the lanes do." onClick={() => pausedList.forEach((name) => act(switchPath(name, switches[name])))}>
            Resume all
          </button>
        </p>
      )}
      {!person && (
        <p class="notice notice-person" role="status" id="person-banner">
          <b>Who are you?</b> Pick your name {IN_APP ? "in Scope Soup's top bar, at the right" : "at the top"} (or add it). People are equals here: anyone answers Scope Soup's questions, takes and releases Items, and the log records who did.
        </p>
      )}
      {/* A switch that changes takes the note off on the server; read it again at once. */}
      <UpgradeNote switches={Object.values(switches).join(" ")} />
      <BranchProtectionNote />
      <PublicCodeNote />
      <MachineSetupNote />
      {(error || failed) && <p class="notice notice-bad" role="alert">{failed ?? `Cannot reach the server: ${error}`}</p>}
      {/* Work of jobs that went (closed, or another machine went on) that this machine could not push yet (#271): tried every 30 minutes. */}
      {(board?.owedPushes ?? []).map((owed) => (
        <p class="notice notice-bad" role="status" key={owed.branch}>
          Work of {owed.id} on {owed.branch} could not be pushed: {owed.error} {owed.advice}. Scope Soup retries every 30 minutes.{" "}
          {owed.letGo
            ? `${owed.id} was let go for a start over; its unpushed work is pushed into the branch when it can be.`
            : `Until the push is through this machine keeps ${owed.id} claimed (not while another machine asks a person about it). To start over, move it to To do: this machine then lets the Item go, and its unpushed work is pushed into the branch when it can be. Or close it.`}
        </p>
      ))}
      {board?.unshared && <UnsharedNotice notice={board.unshared} />}
      <main>
        {board && route.view !== "settings" && route.view !== "stop" && route.view !== "activity" && route.view !== "commits" && route.view !== "usage" && route.view !== "items" && <StatusLine status={board.status} unshared={board.unshared !== undefined} />}
        {!board && !error && route.view !== "settings" && route.view !== "stop" && route.view !== "activity" && route.view !== "commits" && route.view !== "usage" && route.view !== "items" && <p class="empty">Loading…</p>}
        {board && route.view === "overview" && <Overview board={board} busy={busy} onSwitch={act} />}
        {board && route.view === "queue" && <Queue board={board} />}
        {route.view === "items" && <ItemList key={route.query} query={route.query} />}
        {route.view === "settings" && <Settings project={board?.project} openHistory={route.history === true} />}
        {route.view === "stop" && <StopUsing stopped={allStopped} busy={busy} onStop={() => act("/api/stop")} />}
        {route.view === "activity" && <ActivityPage replay={board?.replay === true} />}
        {route.view === "commits" && <CommitsPage />}
        {route.view === "usage" && <Usage />}
      </main>
      <VersionFooter />
      {current.view === "item" && (
        <ItemDialog closeHref={belowHash}>
          <Item key={current.key} refKey={current.key} resources={board?.resources} />
        </ItemDialog>
      )}
      {/* The State menu's Undo toasts live here, so closing the Item or changing view keeps their timers. */}
      <Toasts />
    </>
  );
}

startThemes();
watchActions(window);
render(<App />, document.getElementById("app")!);
