import { refLabel } from "../../work/lib/work.js";

/**
 * 整理结果与画像 (docs/v2/context/source-findings.md) as the pages show them: what a few lines of a chat said
 * (`GET /api/findings`) and what is known about a chat or a person (`GET /api/profiles`). The server
 * gives each reader only what every cited source lets them see; marking one wrong is a retraction that
 * keeps the old one (`POST …/retract`). Loading and marking are in lib/findings-api.ts.
 */

export type FindingKind = "progress" | "decision" | "deadline" | "blocker" | "result" | "ask" | "owner_reply" | "info";
export type Finding = {
  id: string; sourceId: string; chatId: string | null; threadId: string | null; kind: FindingKind;
  itemId: string | null; itemTitle: string | null; topic: string | null; summary: string; refs: string[];
  people: { id: string; name: string; role: string }[]; createdAt: string; by: string; revises: string | null;
  /** The server says whether this reader may mark it wrong (write access to the space of every cited source). */
  canRetract?: boolean;
};
export const profileAspect: Record<string, string> = { purpose: "用途", kind: "类型", topic: "话题", driver: "推进", key_in: "参与", role: "职责", works_on: "跟进" };
export type ProfileFact = { id: string; aspect: string; topic: string | null; text: string; refs: string[]; updatedAt: string; stale: boolean; by: string; canRetract?: boolean };
export type Profile = { subject: string; name: string | null; facts: ProfileFact[] };

export const FINDING_KIND_LABEL: Record<FindingKind, string> = {
  progress: "进展", decision: "决定", deadline: "改期", blocker: "阻塞", result: "结果",
  ask: "有人要本人做或答", owner_reply: "本人回复或办了", info: "背景",
};
/** The colour of a kind, as the timeline's (lib/work.ts changeTone): risk warm, decisions accent, results green. */
export function findingTone(kind: string): "warn" | "accent" | "ok" | "quiet" {
  if (kind === "blocker" || kind === "deadline" || kind === "ask") return "warn";
  if (kind === "decision") return "accent";
  if (kind === "result" || kind === "owner_reply") return "ok";
  return "quiet";
}
export const PERSON_ROLE_LABEL: Record<string, string> = { driver: "推进", asker: "提出", decider: "拍板", helper: "处理" };

/** The people of a finding as one short line: “小王 推进 · 阿青 拍板”. */
export function peopleLine(people: Finding["people"]) {
  return people.filter((p) => p.name || p.id).map((p) => `${p.name || "未知的人"} ${PERSON_ROLE_LABEL[p.role] ?? p.role}`).join(" · ");
}

/** A sentence with its references after it, as Markdown for `RichText` (each opens in the citation drawer). */
export function withRefs(text: string, refs: string[]) {
  const cited = refs.filter((r) => r.startsWith("src:")).map((r, i) => `[${refLabel(r, i)}](${r})`).join(" ");
  // A plain space before them: an ideographic one at a line's end hangs past the box.
  return cited ? `${text} ${cited}` : text;
}

/** The chat a captured chat source is: `meta.chatId`, else its address `lark:oc_…` (a month of history has `@2026-09` after it). */
export function chatIdOf(source: { kind: string; uri: string; meta?: Record<string, unknown> | null }): string | null {
  if (source.kind !== "chat") return null;
  const m = source.meta?.chatId;
  if (typeof m === "string" && /^oc_[\w-]+$/.test(m)) return m;
  return /^lark:(oc_[\w-]+)/.exec(source.uri)?.[1] ?? null;
}
