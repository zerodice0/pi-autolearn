/**
 * Which program loaded the extension. pi and omp share one set of autolearn files, all in pi's agent
 * directory: the settings, the vector cache and the per-host state. omp's own `getAgentDir` names omp's
 * directory, so the omp entry (`omp.ts`) calls `useOmp` before anything reads a path.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

let omp = false;

export const useOmp = (): void => void (omp = true);

/** pi's agent directory, also when omp runs the extension. In omp, `PI_CODING_AGENT_DIR` names omp's directory and is not read. */
export const agentDir = (): string => (omp ? process.env.AUTOLEARN_PI_DIR || join(homedir(), ".pi", "agent") : getAgentDir());
