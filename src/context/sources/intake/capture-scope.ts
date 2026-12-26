import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { personalSpaceOwner } from "../../../kernel/identity/space-jobs.ts";
import { changeRange, type Range } from "../../shared/range.ts";
import { canFile, judgeAgain } from "./archive.ts";
import { judgedForTeam, memberOfSpace } from "./member-homing.ts";
import { getSource } from "../store.ts";
import { captureRules, saveCaptureSetting, type CaptureScope } from "../../../kernel/identity/capture/rules.ts";

/**
 * Who a captured source is for, put on the source (docs/v2/context/capture-privacy.md 第 2 节). Capture writes
 * `meta.captureScope` when the person said something about it: the archive (archive.ts) reads it, and new 仅私下
 * material is hidden from its first line (sources/store.ts). What is already here is changed below.
 */

/** Of what was just captured: 仅私下 when it is not yet. Never the other way: only they loosen it, below or on its page. */
export async function keepPrivate(app: App, userId: string, id: string) {
  const s = await getSource(app, id);
  if (s.visibility !== "private" && await personalSpaceOwner(app, s.spaceId) === userId) await changeRange(app, userId, "source", id, "private");
}

/** They set it for this very chat or document (null: as rules and defaults say from now on), so what is here changes at once. */
export async function chooseScope(app: App, userId: string, id: string, scope: CaptureScope | null) {
  const s = await getSource(app, id);
  if (await personalSpaceOwner(app, s.spaceId) !== userId) return;
  const { captureScope: _, scopeBy: __, ...meta } = s.meta;
  const next = scope ? { ...meta, captureScope: scope } : meta;
  await run(app.db, "update sources set meta = ? where id = ?", JSON.stringify(next), id);
  if (!scope) return;
  if ((scope === "private") !== (s.visibility === "private")) await changeRange(app, userId, "source", id, scope === "private" ? "private" : "mine");
  if (scope !== "shared") {
    await run(app.db, "update source_routes set pending = 0 where source_id = ? and pending = 1", id);
    return;
  }
  const member = await memberOfSpace(app, s.spaceId);
  if (!await canFile(app) || (member && !await judgedForTeam(app, member, { kind: s.kind, meta: next }))) return;
  if (await one(app.db, "select 1 from source_routes where source_id = ? and mode in ('manual', 'rule')", id)) return;
  await judgeAgain(app, id, s.spaceId);
}

/**
 * The page of a chat's material is one more place to say who it is for: kept as the chat's own setting, so that what is
 * said there later, their rules and that page agree. Back to 跟着我 only undoes 仅私下, unless a rule would bring it back.
 */
export async function rangeChosen(app: App, userId: string, id: string, range: Range) {
  const s = await getSource(app, id);
  if (s.kind !== "chat") return;
  const [channel, target] = s.uri.replace(/@.*$/, "").split(":");
  const scope = range === "private" ? "private" : (await captureRules(app, userId)).some((r) => r.enabled && r.scope === "private") ? "mine" : null;
  await saveCaptureSetting(app, userId, channel, { kind: "chat", target, scope });
}
