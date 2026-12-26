import { seqFlatMap } from "../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { findUser, personalSpaceId, userName } from "../../core/users.ts";
import { HttpError, json, newId, now } from "../../core/util.ts";
import { channelErasures, erasureOf } from "../../kernel/channels/erasure-points.ts";
import { decisionMakers, type Decision } from "../../kernel/identity/decisions.ts";
import { decidedNote } from "../../kernel/proposals/asks.ts";
import { listVisibleProposals, readProposalDetail } from "../../kernel/proposals/service.ts";
import type { Level, Proposal, ProposalKind } from "../../kernel/proposals/types.ts";
import { canonicalSourceId } from "../sources/links/duplicates.ts";
import { eraseRight } from "./access.ts";
import { describe, makePlan } from "./plan.ts";
import type { Scope } from "./scope.ts";
import { confirm } from "./service.ts";

/**
 * Asking for what someone else collected to be deleted (docs/v2/context/capture-privacy.md 4.1): by a person whose words
 * are in it or who is named in it, decided by whoever may delete it. The proposal names no title and no words: it stays
 * after the material is gone. What it is of is looked up when somebody opens it.
 */
const KIND = "erase-request";
const input = z.object({
  source: z.string().min(1).max(200),
  /** Of a chat, these lines; left out, the lines they said or are named in. Anything else is asked for whole. */
  lines: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional(),
  reason: z.string().trim().min(1, "写上为什么要删").max(500),
});
type Change = { sourceId: string; spaceId: string; chat: boolean; scope: Scope; lines: number[]; hash: string; reason: string };
const changeOf = (p: Proposal) => p.change as Change;

/** The lines of a material they said or are named in. */
async function linesOf(app: App, userId: string, s: { id: string; uri: string; text: string }): Promise<number[]> {
  const known = await all<{ external_id: string; display: string }>(app.db, "select external_id, display from identities where user_id = ?", userId), channel = erasureOf(s.uri);
  const names = [...new Set([(await findUser(app, userId))!.name, ...await seqFlatMap(known, async (k) => [k.display, ...await seqFlatMap(channelErasures(), async (c) => await c.names(app, k.external_id))])])].filter((n) => n.length > 1);
  const out = new Set(await seqFlatMap(known, async (k) => (await channel?.find(app, [s.id], { person: k.external_id }))?.map((l) => l.line) ?? []));
  s.text.split("\n").forEach((l, i) => { if (names.some((n) => l.includes(n))) out.add(i + 1); });
  return [...out].sort((a, b) => a - b);
}

const spans = (lines: number[]) => {
  const out: { from: number; to: number }[] = [];
  for (const n of lines) { const last = out.at(-1); if (last && last.to === n - 1) last.to = n; else out.push({ from: n, to: n }); }
  return out;
};
const said = (lines: number[]) => spans(lines).map((s) => (s.from === s.to ? `L${s.from}` : `L${s.from}-L${s.to}`)).join("、");
const decisionOf = (p: Proposal): Decision => ({ action: "space.manage", spaceId: changeOf(p).spaceId });

export const eraseRequestProposalKind: ProposalKind = {
  id: KIND, label: "申请删除", store: "proposals", schema: input, rejectReason: true,
  async create(app, raw, caller) {
    const a = input.parse(raw), id = await canonicalSourceId(app, a.source), right = await eraseRight(app, caller.userId, id);
    const s = await one<{ id: string; space_id: string; uri: string; kind: string; text: string; hash: string; owner_id: string | null; home: string }>(app.db,
      "select s.id, s.space_id, s.uri, s.kind, s.text, s.hash, p.owner_id, p.kind home from sources s join spaces p on p.id = s.space_id where s.id = ? and s.deleted_at is null", id);
    if (!s || right === "none") throw new HttpError(404, "要找的内容不存在");
    if (right !== "apply") throw new HttpError(400, right === "shared" ? "你也采了这一份，直接撤掉自己那份就行" : "这份你能直接删，不用申请");
    const theirs = await linesOf(app, caller.userId, s), chat = s.kind === "chat";
    const lines = !chat ? [] : a.lines ? Array.from({ length: Math.min(Math.max(a.lines[1] - a.lines[0], 0), 20_000) + 1 }, (_, i) => a.lines![0] + i) : theirs;
    if (!(chat ? lines.some((n) => theirs.includes(n)) : theirs.length)) throw new HttpError(403, "只能申请删除有你说的话、或者写到你的材料");
    for (const r of await all<{ state: string; origin: string; change: string }>(app.db, "select state, origin, change from proposals where kind = ? and state in ('draft', 'pending', 'processing', 'rejected')", KIND)) {
      const had = JSON.parse(r.change) as Change;
      if (had.sourceId !== id || json<{ userId?: string }>(r.origin, {}).userId !== caller.userId) continue;
      if (r.state !== "rejected") throw new HttpError(409, "这份材料你已经申请过了，等答复以后才能再提");
      if (chat ? lines.every((n) => had.lines.includes(n)) : had.hash === s.hash) throw new HttpError(409, "上次没有同意，内容也没有变，不能再提");
    }
    // By their messages: a chat's older months are put aside, and its lines with them.
    const text = s.text.split("\n"), ids = lines.flatMap((n) => /\(([\w-]+)\)$/.exec(text[n - 1] ?? "")?.[1] ?? []);
    const scope: Scope = !chat ? { kind: "sources", sources: [{ id }] } : ids.length === lines.length && ids.length <= 2000 ? { kind: "messages", source: id, messages: ids } : { kind: "sources", sources: spans(lines).map((l) => ({ id, ...l })) };
    const personal = s.home === "personal", space: Level = { level: "space", spaceId: s.space_id };
    return {
      ref: { kind: KIND, id: newId("p") }, title: chat ? `删除一段聊天里的 ${lines.length} 行` : "删除一份材料",
      from: personal ? { level: "personal", userId: caller.userId, spaceId: personalSpaceId(caller.userId) } : space, to: personal ? { level: "personal", userId: s.owner_id!, spaceId: s.space_id } : space,
      change: { sourceId: id, spaceId: s.space_id, chat, lines, hash: s.hash, reason: a.reason, scope } satisfies Change,
      origin: { type: caller.runId ? "agent" : "human", userId: caller.userId, runId: caller.runId }, evidence: { refs: [`src:${id}`] },
      state: "pending", nativeState: "pending", version: "", decision: null, decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: now(),
    };
  },
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: KIND, id }),
  visibleTo: (_app, _userId, entries) => entries.map(() => false),
  decision: (_app, p) => decisionOf(p),
  async validate(app, p, caller) {
    if (p.state !== "pending") return;
    if (!["own", "manage"].includes(await eraseRight(app, caller.userId, changeOf(p).sourceId))) throw new HttpError(403, "这份材料不归你删");
    if (await one(app.db, "select 1 from sources where id = ? and deleted_at is not null", changeOf(p).sourceId)) throw new HttpError(409, "这份材料已经删掉了");
  },
  /** What it would take, by count: the person asking opens this too, and what was written from it is not theirs to see. */
  async preview(app, p) {
    const c = changeOf(p), s = (await one<{ title: string; name: string; deleted_at: string | null }>(app.db, "select s.title, p.name, s.deleted_at from sources s join spaces p on p.id = s.space_id where s.id = ?", c.sourceId))!;
    const note = await decidedNote(app, p), reason = [{ label: "理由", before: null, after: c.reason }, ...(note ? [{ label: "答复", before: null, after: note }] : [])];
    if (s.deleted_at) return [{ label: "材料", before: null, after: "已经删掉了" }, ...reason];
    const [by] = await decisionMakers(app, decisionOf(p)), impact = by && await describe(app, by, await makePlan(app, by, c.scope));
    return [{ label: "材料", before: `「${s.title}」（${s.name}）${c.chat ? `的 ${said(c.lines)}` : ""}`, after: null }, ...reason,
      ...(impact && p.state === "pending" ? [{ label: "会影响", before: null, after: `只靠它写的 ${impact.only.length} 处一起删；还有别的依据的 ${impact.shared.length} 处去掉它以后重写` }] : [])];
  },
  async adopt(app, p, caller) {
    const e = await confirm(app, caller.userId, { scope: changeOf(p).scope, reason: `${await userName(app, p.origin.userId!)}申请：${changeOf(p).reason}` });
    return { ...p, resultRefs: [`erasure:${e.id}`], undoUntil: null };
  },
  summary: (p) => ({ text: `理由：${changeOf(p).reason}`, link: `#/sources/${encodeURIComponent(changeOf(p).sourceId)}` }),
};
