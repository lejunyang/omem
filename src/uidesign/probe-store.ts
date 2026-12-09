/**
 * Page probes kept for later checks (docs/v2/ui-design.md §8.3): a probe taken in a run (the browser
 * extension's snapshot, the host's headless browser, a Figma frame) is saved under the data directory
 * with the space it belongs to, and read back by id. `uidesign_check` reads it from here.
 *
 * A minimal store for the check wiring (B1c); the snapshot package (B1b) owns the real one and the two
 * are lined up when merged. The file is `<home>/uidesign/probes/<id>.json`: `{ space, runId, at, probe }`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../core/app.ts";
import { newId, now } from "../core/util.ts";
import type { Probe } from "./types.ts";

const ID = /^prb[0-9a-z]{12,40}$/;
const dir = (app: App) => join(app.home, "uidesign", "probes");

type Stored = { space: string; runId: string | null; at: string; probe: Probe };

/** Keep a probe for the space; returns its id (the handle tools pass around). */
export function saveProbe(app: App, runId: string | null, probe: Probe, space: string): string {
  const id = newId("prb");
  mkdirSync(dir(app), { recursive: true });
  const stored: Stored = { space, runId, at: now(), probe };
  writeFileSync(join(dir(app), `${id}.json`), JSON.stringify(stored));
  return id;
}

function readStored(app: App, id: string): Stored | null {
  if (!ID.test(id)) return null;
  const file = join(dir(app), `${id}.json`);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Stored;
  } catch {
    return null;
  }
}

/** The probe by id, or null (unknown id, or a file that does not read). */
export function readProbe(app: App, id: string): Probe | null {
  return readStored(app, id)?.probe ?? null;
}

/** Which space and run a probe belongs to: callers check the space before reading it. */
export function probeInfo(app: App, id: string): { space: string; runId: string | null; at: string } | null {
  const s = readStored(app, id);
  return s ? { space: s.space, runId: s.runId, at: s.at } : null;
}
