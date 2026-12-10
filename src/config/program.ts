// Whether a program can be started, for what the levels need: the agent CLI from level 1.

import { onPath } from "../hosts/platform.ts";

/** Whether a program can be started: a path that exists, or a bare name found on PATH (with PATHEXT on Windows). */
export function programFound(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (command.trim() === "") return false;
  return onPath(command, env, platform);
}
