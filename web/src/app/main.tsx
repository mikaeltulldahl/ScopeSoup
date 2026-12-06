// The app's page (decision 174): a tab per project across the top, like Sourcetree, each showing that project's own board
// (served by the app under /p/<slug>/), and a "+" tab to start a new project. The bar starts with the logo and ends with who
// you are, one pick for every project's board. A tab is renamed with a double-click or its right-click menu. The menu turns Run
// on startup and the tray icon on and off, says how to install the app, and quits Scope Soup. Closing the window quits nothing.

import { h, render } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { PersonPicker } from "../PersonPicker.tsx";
import { currentPerson, personHeaders } from "../person.ts";
import { checkRename, projectColour } from "../project.ts";
import { THEMES } from "../theme.ts";
import { startThemes, useThemeId } from "../useTheme.ts";
import "../styles.css";
import "./app.css";
import type { AppProject, AppStatus, Switch, WorkState } from "./shell.ts";
import { NEW_TAB, STATE_WORDS, shownTab, tabFromHash, tabLabels, tabTitle } from "./shell.ts";

interface InstallPrompt extends Event {
  prompt(): Promise<void>;
}

async function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

function useStatus(): { status: AppStatus | null; down: boolean; reload: () => void } {
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [down, setDown] = useState(false);
  const reload = useCallback(() => {
    fetch("/app/api/status", { headers: { Accept: "application/json" } })
      .then((response) => (response.ok ? (response.json() as Promise<AppStatus>) : Promise.reject(new Error(String(response.status)))))
      .then((next) => {
        setStatus(next);
        setDown(false);
      })
      .catch(() => setDown(true));
  }, []);
  useEffect(() => {
    reload();
    const timer = window.setInterval(reload, 3000);
    return () => window.clearInterval(timer);
  }, [reload]);
  return { status, down, reload };
}

/** Each running project's work state, asked of its own server now and then. */
function useWork(projects: readonly AppProject[]): Map<string, WorkState> {
  const [work, setWork] = useState(new Map<string, WorkState>());
  const running = projects.filter((project) => project.state === "running").map((project) => project.slug).join(" ");
  useEffect(() => {
    const ask = () => {
      for (const slug of running.split(" ").filter(Boolean)) {
        fetch(`/p/${slug}/api/status`)
          .then((response) => (response.ok ? (response.json() as Promise<{ agents?: WorkState }>) : null))
          .then((body) => {
            if (body?.agents) setWork((before) => new Map(before).set(slug, body.agents!));
          })
          .catch(() => undefined);
      }
    };
    ask();
    const timer = window.setInterval(ask, 10_000);
    return () => window.clearInterval(timer);
  }, [running]);
  return work;
}

/** The people the running projects know, for the picker in the bar: a name new to a project joins its people when it is used there. */
function usePeople(projects: readonly AppProject[]): { known: string[]; names: Record<string, string> } {
  const [people, setPeople] = useState<{ known: string[]; names: Record<string, string> }>({ known: [], names: {} });
  const running = projects.filter((project) => project.state === "running").map((project) => project.slug).join(" ");
  useEffect(() => {
    const ask = () => {
      const slugs = running.split(" ").filter(Boolean);
      void Promise.all(
        slugs.map((slug) =>
          fetch(`/p/${slug}/api/board`, { headers: { Accept: "application/json" } })
            .then((response) => (response.ok ? (response.json() as Promise<{ people?: string[]; peopleNames?: Record<string, string> }>) : null))
            .catch(() => null),
        ),
      ).then((boards) => {
        const known = new Set<string>();
        const names: Record<string, string> = {};
        for (const board of boards) {
          for (const name of board?.people ?? []) known.add(name);
          Object.assign(names, board?.peopleNames ?? {});
        }
        setPeople({ known: [...known], names });
      });
    };
    ask();
    const timer = window.setInterval(ask, 30_000);
    return () => window.clearInterval(timer);
  }, [running]);
  return people;
}

function useHashTab(): [string | null, (tab: string) => void] {
  const [named, setNamed] = useState(tabFromHash(location.hash));
  useEffect(() => {
    const onChange = () => setNamed(tabFromHash(location.hash));
    window.addEventListener("hashchange", onChange);
    // Opened again from outside (`scopesoup open`) while the window is open: the launch's address names the tab.
    const queue = (window as unknown as { launchQueue?: { setConsumer(consumer: (params: { targetURL?: string }) => void): void } }).launchQueue;
    queue?.setConsumer((params) => {
      if (params.targetURL) setNamed(tabFromHash(new URL(params.targetURL).hash));
    });
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  const pick = useCallback((tab: string) => {
    history.replaceState(null, "", `#/${tab}`);
    setNamed(tab);
  }, []);
  return [named, pick];
}

function NotRunning({ project, onStart }: { project: AppProject; onStart: () => void }) {
  return (
    <section class="app-panel" aria-live="polite">
      <h1>{project.name}</h1>
      <p>Its server is {STATE_WORDS[project.state]}.</p>
      {project.error && <pre class="app-error">{project.error}</pre>}
      <p class="muted">Its output: <code>{project.logFile}</code></p>
      {(project.state === "stopped" || project.state === "failed") && <p><button type="button" onClick={onStart}>Start it again</button></p>}
    </section>
  );
}

function NewProject() {
  return (
    <section class="app-panel">
      <h1>Start a new project</h1>
      <p>Scope Soup is set up for a repository by its onboarding, in a Claude Code session:</p>
      <ol class="app-steps">
        <li>Open a terminal in the repository's folder (a clone of it on this computer), or any folder for a new repository, and start <code>claude</code>.</li>
        <li>Run <code>/scopesoup:scopesoup-onboard</code>. It asks three questions and changes nothing before your yes. It offers "Existing repository" (a clone you have) or "New repository" (one it sets up for you now).</li>
        <li>When it is done, the project gets its own tab here by itself.</li>
      </ol>
      <p class="muted">The onboarding comes with Scope Soup's Claude Code plugin; the install is in Scope Soup's RUNNING.md, "Onboarding with the Claude Code plugin".</p>
    </section>
  );
}

/** A switch of the menu: greyed out with the reason on hover where it cannot be switched here. */
function SwitchRow({ label, help, state, busy, onChange }: { label: string; help?: string; state: Switch; busy: boolean; onChange: (on: boolean) => void }) {
  const why = state.available ? undefined : state.why;
  return (
    <label class={`app-menu-row app-switch${why ? " unavailable" : ""}`} title={why}>
      <input type="checkbox" checked={state.available && state.on} disabled={busy || !state.available} onChange={(event) => onChange((event.target as HTMLInputElement).checked)} />
      <span>
        {label}
        {help && <small class="muted">{help}</small>}
        {why && <small class="muted">{why}</small>}
        {state.available && state.problem && <small class="app-problem">{state.problem}</small>}
      </span>
    </label>
  );
}

function Menu({ status, install, onClose, onChanged }: { status: AppStatus; install: InstallPrompt | null; onClose: () => void; onChanged: () => void }) {
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const flip = async (path: string, on: boolean) => {
    setBusy(true);
    const response = await postJson(path, { on }).catch(() => null);
    const body = (await response?.json().catch(() => null)) as { error?: { message?: string } } | null;
    setProblem(response?.ok ? "" : (body?.error?.message ?? "Scope Soup did not answer."));
    setBusy(false);
    onChanged();
  };
  return (
    <div class="app-menu" role="menu">
      <SwitchRow label="Run on startup" help="Scope Soup starts in the background when you log in to Windows." state={status.startup} busy={busy} onChange={(on) => void flip("/app/api/startup", on)} />
      <SwitchRow
        label="Tray icon"
        help="An icon by the clock to open or quit Scope Soup. Turning it on compiles a small program with Windows' own C# compiler."
        state={status.tray}
        busy={busy}
        onChange={(on) => void flip("/app/api/tray", on)}
      />
      {problem && <p class="app-menu-row app-problem">{problem}</p>}
      <div class="app-menu-row">
        {install ? (
          <button type="button" onClick={() => void install.prompt().then(onClose)}>Install Scope Soup as an app</button>
        ) : (
          <p class="muted">
            Install it as an app (its own window and icon, no admin rights): in Chrome or Edge, the install button at the right of the address bar, or the
            browser's menu, "Cast, save and share", "Install page as app" (Edge: "Apps", "Install this site as an app"). Once installed, this window is the app's.
          </p>
        )}
      </div>
      <div class="app-menu-row">
        <button type="button" class="stop" title="Every project's server stops; running sessions are ended as Stop ends them. Closing the window instead keeps the work going." onClick={() => void postJson("/app/api/quit", {}).catch(() => undefined)}>
          Quit Scope Soup
        </button>
      </div>
      <p class="app-menu-row muted">Scope Soup {status.version}</p>
    </div>
  );
}

/** Renames a project (its display name, in its settings) through its own server, as the board's header did. */
async function renameProject(slug: string, name: string): Promise<void> {
  const response = await fetch(`/p/${slug}/api/config`, { method: "POST", headers: { "Content-Type": "application/json", ...personHeaders() }, body: JSON.stringify({ project: name }) });
  if (response.ok) return;
  const body = (await response.json().catch(() => null)) as { errors?: string[]; error?: { message?: string } } | null;
  throw new Error(body?.errors?.join(" ") ?? body?.error?.message ?? `The project's server answered ${response.status}.`);
}

/** The tab's name in place, for typing a new one: Enter or leaving it saves, Escape does not. */
function RenameField({ project, onDone }: { project: AppProject; onDone: (problem: string | null) => void }) {
  const [typed, setTyped] = useState(project.name);
  const done = useRef(false);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (!save) return onDone(null);
    const checked = checkRename(typed, project.name);
    if ("problem" in checked) return onDone(checked.problem);
    if ("same" in checked) return onDone(null);
    if (!currentPerson()) return onDone("pick who you are at the right of this bar first: a rename names who made it.");
    renameProject(project.slug, checked.name).then(() => onDone(null), (problem: unknown) => onDone(problem instanceof Error ? problem.message : String(problem)));
  };
  return (
    <input
      class="app-rename"
      type="text"
      value={typed}
      aria-label={`New name for ${project.name}`}
      ref={(input) => input?.focus()}
      onInput={(event) => setTyped(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") finish(true);
        else if (event.key === "Escape") finish(false);
      }}
      onBlur={() => finish(true)}
    />
  );
}

function App() {
  const { status, down, reload } = useStatus();
  const [named, pick] = useHashTab();
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [tabMenu, setTabMenu] = useState<{ slug: string; x: number; y: number } | null>(null);
  const [renameProblem, setRenameProblem] = useState<string | null>(null);
  // An ask to show a tab (`scopesoup open`, the tray's Open) is followed once; on loading, only when the address names no tab.
  const lastShown = useRef<number | null>(null);
  useEffect(() => {
    const shown = status?.shown;
    if (!status) return;
    const first = lastShown.current === null;
    lastShown.current = shown?.n ?? 0;
    if (!shown || (first && named !== null)) return;
    if (shown.slug) pick(shown.slug);
  }, [status?.shown?.n]);
  useEffect(() => {
    if (!tabMenu) return;
    const close = () => setTabMenu(null);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
      window.removeEventListener("blur", close);
    };
  }, [tabMenu]);
  const [install, setInstall] = useState<InstallPrompt | null>(null);
  const projects = status?.projects ?? [];
  const work = useWork(projects);
  const people = usePeople(projects);
  const theme = THEMES[useThemeId()];
  const menuRef = useRef<HTMLSpanElement>(null);
  // The menu closes on a click outside it, on Escape, and when a board in the frame is clicked (this window loses focus).
  useEffect(() => {
    if (!menu) return;
    const onDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(false);
    };
    const onBlur = () => setMenu(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [menu]);
  useEffect(() => {
    const onPrompt = (event: Event) => {
      event.preventDefault();
      setInstall(event as InstallPrompt);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", () => setInstall(null));
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, []);

  if (!status) {
    return <main class="app-panel">{down ? <><h1>Scope Soup is not running</h1><p>Start it with "Start Scope Soup" in the Start menu, or <code>scopesoup open</code>.</p></> : <p class="muted">Loading…</p>}</main>;
  }
  const tab = shownTab(named, projects);
  const labels = tabLabels(projects);
  const current = projects.find((project) => project.slug === tab);
  document.title = current ? `Scope Soup · ${labels.get(current.slug)}` : "Scope Soup";
  return (
    <div class="app">
      <nav class="app-tabs" aria-label="Projects">
        <span class="brand app-brand">
          <svg class={`mark${[...work.values()].includes("started") ? " active" : ""}`} viewBox="0 0 32 32" aria-hidden="true">
            {theme.mark.map((shape, index) => h(shape.tag, { key: index, class: shape.cls, ...shape.attrs }))}
          </svg>
          Scope Soup
        </span>
        {projects.map((project) => (
          <a
            key={project.slug}
            href={`#/${project.slug}`}
            class={`app-tab state-${project.state}`}
            aria-current={project.slug === tab ? "page" : undefined}
            title={`${tabTitle(project, work.get(project.slug))}. Double-click to rename.`}
            onClick={(event) => {
              event.preventDefault();
              setMenu(false);
              pick(project.slug);
            }}
            onDblClick={(event) => {
              event.preventDefault();
              if (project.state === "running") setRenaming(project.slug);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              setTabMenu({ slug: project.slug, x: event.clientX, y: event.clientY });
            }}
          >
            <span class={`app-dot work-${work.get(project.slug) ?? "none"}`} style={{ "--project": projectColour(project.name) }} aria-hidden="true" />
            {renaming === project.slug ? (
              <RenameField
                project={project}
                onDone={(problem) => {
                  setRenaming(null);
                  setRenameProblem(problem);
                  reload();
                }}
              />
            ) : (
              labels.get(project.slug)
            )}
          </a>
        ))}
        <a
          href={`#/${NEW_TAB}`}
          class="app-tab app-new"
          aria-current={tab === NEW_TAB ? "page" : undefined}
          title="Start a new project"
          aria-label="Start a new project"
          onClick={(event) => {
            event.preventDefault();
            setMenu(false);
            pick(NEW_TAB);
          }}
        >
          +
        </a>
        <span class="app-spacer" />
        {down && <span class="app-down" role="status">Scope Soup does not answer</span>}
        <span class="app-person">
          <PersonPicker known={people.known} names={people.names} />
        </span>
        <span ref={menuRef} class="app-menu-wrap">
          <button type="button" class="app-menu-button" aria-expanded={menu} aria-label="Scope Soup's settings and menu" title="Settings and menu: run on startup, tray icon, install, quit" onClick={() => setMenu(!menu)}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
          {menu && <Menu status={status} install={install} onClose={() => setMenu(false)} onChanged={reload} />}
        </span>
      </nav>
      {tabMenu && (
        <div class="app-menu app-tab-menu" role="menu" style={{ left: `${tabMenu.x}px`, top: `${tabMenu.y}px` }} onMouseDown={(event) => event.stopPropagation()}>
          <button
            type="button"
            role="menuitem"
            disabled={projects.find((project) => project.slug === tabMenu.slug)?.state !== "running"}
            title="The project's name, as its board and its tab show it. Its server must be running."
            onClick={() => {
              setRenaming(tabMenu.slug);
              setTabMenu(null);
            }}
          >
            Rename
          </button>
        </div>
      )}
      {status.listProblem && (
        <p class="notice app-rename-problem" role="status">
          This computer's list of projects: {status.listProblem}. New projects get no tab until it can be read again.
        </p>
      )}
      {renameProblem && (
        <p class="notice app-rename-problem" role="alert">
          The project was not renamed: {renameProblem}{" "}
          <button type="button" onClick={() => setRenameProblem(null)}>OK</button>
        </p>
      )}
      {/* Only the shown tab's board is open: each open board keeps an event stream, and a browser allows few at one address. */}
      {current && current.state === "running" && <iframe key={current.slug} class="app-board" src={`/p/${current.slug}/`} title={`${current.name}'s board`} />}
      {current && current.state !== "running" && <NotRunning project={current} onStart={() => void postJson("/app/api/project", { slug: current.slug, action: "start" }).then(reload)} />}
      {tab === NEW_TAB && <NewProject />}
    </div>
  );
}

startThemes();
if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
render(<App />, document.getElementById("app")!);
