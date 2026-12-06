// Synthetic projects for the app's trial and its slow test: stand-ins (src/standin.ts) at level 0, so the board shows the work
// and nothing runs, each named as given; for the trial, with Items held by made-up people, so the picker has names to offer.
// Nothing outside `folder` is written.

import { join } from "node:path";
import { metaSettings } from "../config/metaSettings.ts";
import { runItemCli } from "../items/cli.ts";
import { buildStandin, standinShared, STANDIN } from "../standin.ts";

/** Made-up people and the Items they hold, for the trial. */
export const TRIAL_PEOPLE: readonly { who: string; title: string }[] = [
  { who: "Ada Lund", title: "Tide table for the coming week" },
  { who: "Bo Ek", title: "Units for wave height" },
  { who: "Cleo Sand", title: "Dark theme for the chart" },
];

/** Builds one stand-in per name in `folder/<name>`, each with an Item held by each of `people`; their config files, in order. */
export async function trialProjects(folder: string, names: readonly string[], people: readonly { who: string; title: string }[] = []): Promise<string[]> {
  const configs: string[] = [];
  for (const name of names) {
    const standin = await buildStandin(join(folder, name));
    const settings = metaSettings();
    const saved = await settings.save({ repoPath: standin.metaRepo, remote: "origin", machine: "standin", by: STANDIN.author.name, update: () => ({ ...standinShared(), project: name, level: 0 }) });
    await settings.stop();
    if (!saved.ok) throw new Error(`The ${name} stand-in's settings could not be written: ${saved.error}`);
    for (const { who, title } of people) {
      const lines: string[] = [];
      // No server: the Item is written to the stand-in's meta branch (a dead address keeps the command off any real board).
      const code = await runItemCli(["new", "--title", title, "--claim", "--config", standin.configFile], {
        env: { ...process.env, SCOPESOUP_PERSON: who, SCOPESOUP_URL: "http://127.0.0.1:9", SCOPESOUP_CONFIG: standin.configFile },
        cwd: folder,
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
      });
      if (code !== 0) throw new Error(`${who}'s Item in the ${name} stand-in could not be made: ${lines.join(" ")}`);
    }
    configs.push(standin.configFile);
  }
  return configs;
}
