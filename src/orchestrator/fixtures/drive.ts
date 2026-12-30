// For the tests that run only on Windows: a drive letter that stands for a folder.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

/** Makes a `subst` drive for `folder` (no admin rights needed) and returns its root, such as `R:\`. */
export function substDrive(folder: string): { root: string; remove(): void } {
  const letter = [..."RSTUVWXYZQPONM"].find((each) => !existsSync(`${each}:\\`));
  if (!letter) throw new Error("No free drive letter.");
  execFileSync("subst", [`${letter}:`, folder], { stdio: "pipe", windowsHide: true });
  return { root: `${letter}:\\`, remove: () => void execFileSync("subst", [`${letter}:`, "/d"], { stdio: "pipe", windowsHide: true }) };
}
