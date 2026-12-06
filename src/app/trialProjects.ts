// Synthetic projects for the app's trial and its slow test: stand-ins (src/standin.ts) at level 0, so the board shows the work
// and nothing runs, each named as given. For the trial each gets its own Items: some held by made-up people, so the picker has
// names to offer, and some free in To do, so their cards have vote buttons. Nothing outside `folder` is written.

import { join } from "node:path";
import { metaSettings } from "../config/metaSettings.ts";
import { runItemCli } from "../items/cli.ts";
import { buildStandin, standinShared, STANDIN } from "../standin.ts";

/** A trial project's Items: held by a made-up person each, and free in To do (in that order). */
export interface TrialItems {
  held: readonly { who: string; title: string }[];
  todo: readonly string[];
}

/** The trial's two projects, each with Items of its own. */
export const TRIAL_ITEMS: Readonly<Record<string, TrialItems>> = {
  tidepool: {
    held: [
      { who: "Ada Lund", title: "Tide table for the coming week" },
      { who: "Bo Ek", title: "Units for wave height" },
    ],
    todo: ["Moon phase beside each day", "Print view of the month", "Warn before a spring tide"],
  },
  harbour: {
    held: [
      { who: "Cleo Sand", title: "Berth list sorted by length" },
      { who: "Ada Lund", title: "Fuel dock opening hours" },
    ],
    todo: ["Map of the guest moorings", "Booking form for a berth", "Show the harbour master's phone number"],
  },
};

/** Builds one stand-in per name in `folder/<name>`, with the Items `items` names for it; their config files, in order. */
export async function trialProjects(folder: string, names: readonly string[], items: Readonly<Record<string, TrialItems>> = {}): Promise<string[]> {
  const configs: string[] = [];
  for (const name of names) {
    const standin = await buildStandin(join(folder, name));
    const settings = metaSettings();
    const saved = await settings.save({ repoPath: standin.metaRepo, remote: "origin", machine: "standin", by: STANDIN.author.name, update: () => ({ ...standinShared(), project: name, level: 0 }) });
    await settings.stop();
    if (!saved.ok) throw new Error(`The ${name} stand-in's settings could not be written: ${saved.error}`);
    // No server: each Item is written to the stand-in's meta branch.
    const item = async (who: string, args: string[]): Promise<string> => {
      const lines: string[] = [];
      const code = await runItemCli([...args, "--no-server", "--config", standin.configFile], {
        env: { ...process.env, SCOPESOUP_PERSON: who, SCOPESOUP_CONFIG: standin.configFile },
        cwd: folder,
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
      });
      if (code !== 0) throw new Error(`In the ${name} stand-in, \`item ${args.join(" ")}\` failed: ${lines.join(" ")}`);
      return lines.join("\n");
    };
    const planned = items[name] ?? { held: [], todo: [] };
    for (const { who, title } of planned.held) await item(who, ["new", "--title", title, "--claim"]);
    // Free in To do: filed held (which puts it in To do), then given back.
    for (const title of planned.todo) {
      const filed = /Filed ([A-Za-z0-9-]+):/.exec(await item("Bo Ek", ["new", "--title", title, "--claim"]))?.[1];
      if (!filed) throw new Error(`In the ${name} stand-in, "${title}" was filed without an id it could be given back by.`);
      await item("Bo Ek", ["release", filed]);
    }
    configs.push(standin.configFile);
  }
  return configs;
}
