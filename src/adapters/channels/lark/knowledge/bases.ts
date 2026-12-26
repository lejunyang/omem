import { createHash } from "node:crypto";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { HttpError, json } from "../../../../core/util.ts";
import { larkConfig } from "../module/config.ts";

export const KB_STATUSES = ["new", "proposed", "later", "mapped", "ignored"] as const;
export type KbStatus = (typeof KB_STATUSES)[number];
export const PRIORITIES = ["high", "normal", "low"] as const;
export type Priority = (typeof PRIORITIES)[number];
export const KB_LEVELS = ["focus", "normal", "reference"] as const;
export type KbLevel = (typeof KB_LEVELS)[number];
export const NEW_SPACE_KINDS = ["project", "topic", "learning"] as const;

export const newSpaceSchema = z.object({
  id: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,40}$/, "空间 id 用小写字母、数字和连字符"),
  name: z.string().trim().min(1).max(40),
  kind: z.enum(NEW_SPACE_KINDS).default("topic"),
  description: z.string().trim().min(1).max(300),
});
export type NewSpace = z.infer<typeof newSpaceSchema>;

export type KbProposal = {
  action: "map" | "create" | "ignore" | "later";
  space?: string;
  newSpace?: NewSpace;
  priority: Priority;
  level: KbLevel;
  reason: string;
  by: string;
  runId: string | null;
  at: string;
  /** The direction the proposal was made under (hash): a `later` one is looked at again once it changes. */
  direction: string;
};
export type KbSample = { roots: { title: string; type: string; children: string[]; more: boolean }[]; rootCount: number; more: boolean; at: string; error?: string };

export type Row = {
  id: string;
  name: string;
  description: string;
  space_type: string | null;
  visibility: string | null;
  discovered_at: string | null;
  last_seen_at: string | null;
  gone_at: string | null;
  sample: string | null;
  status: string;
  target_space: string | null;
  priority: string;
  level: string;
  daily_share: number | null;
  proposal: string | null;
  scouted_at: string | null;
  decided_at: string | null;
  decided_by: string | null;
  paused: number;
  crawl_id: string | null;
};
export type KnowledgeBase = {
  id: string;
  name: string;
  description: string;
  spaceType: string | null;
  visibility: string | null;
  discoveredAt: string | null;
  lastSeenAt: string | null;
  goneAt: string | null;
  sample: KbSample | null;
  status: KbStatus;
  targetSpace: string | null;
  priority: Priority;
  level: KbLevel;
  dailyShare: number | null;
  proposal: KbProposal | null;
  scoutedAt: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  paused: boolean;
  crawlId: string | null;
};
export const toKb = (r: Row): KnowledgeBase => ({
  id: r.id,
  name: r.name,
  description: r.description,
  spaceType: r.space_type,
  visibility: r.visibility,
  discoveredAt: r.discovered_at,
  lastSeenAt: r.last_seen_at,
  goneAt: r.gone_at,
  sample: json<KbSample | null>(r.sample, null),
  status: (KB_STATUSES as readonly string[]).includes(r.status) ? (r.status as KbStatus) : "new",
  targetSpace: r.target_space,
  priority: (PRIORITIES as readonly string[]).includes(r.priority) ? (r.priority as Priority) : "normal",
  level: (KB_LEVELS as readonly string[]).includes(r.level) ? (r.level as KbLevel) : "normal",
  dailyShare: r.daily_share,
  proposal: json<KbProposal | null>(r.proposal, null),
  scoutedAt: r.scouted_at,
  decidedAt: r.decided_at,
  decidedBy: r.decided_by,
  paused: !!r.paused,
  crawlId: r.crawl_id,
});

export const STATUS_LABELS: Record<KbStatus, string> = { new: "还没判断", proposed: "有建议待确认", later: "先放着", mapped: "已归入空间", ignored: "不读" };
export const PRIORITY_LABELS: Record<Priority, string> = { high: "高", normal: "中", low: "低" };
export const WEIGHT: Record<Priority, number> = { high: 3, normal: 2, low: 1 };
export const RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 };
export const SCOUT_BATCH = 25;
/** A knowledge base the scout passed over is offered again after this long. */
export const RESCOUT_MS = 7 * 86400_000;
/** A sample older than this is taken again before the knowledge base is judged. */
export const SAMPLE_MS = 30 * 86400_000;
/** A finished crawl is walked again after this long, for pages added since. */
export const REWALK_MS = 7 * 86400_000;
/** What the shallow look reads of a new knowledge base: top-level titles, the children of the first few. */
export const KB_SAMPLE = { roots: 50, expand: 5, children: 10 };

let throttleMs = 300;
/** Tests: no pause between Feishu calls. */
export function setKbThrottleForTests(ms: number) {
  throttleMs = ms;
}
export const pause = () => (throttleMs ? new Promise((r) => setTimeout(r, throttleMs)) : Promise.resolve());

export const ROW = "select * from wiki_spaces";
export async function getKb(app: App, id: string): Promise<KnowledgeBase | null> {
  const r = await one<Row>(app.db, `${ROW} where id = ? and discovered_at is not null`, id);
  return r ? toKb(r) : null;
}
export async function mustKb(app: App, id: string) {
  const kb = await getKb(app, id);
  if (!kb) throw new HttpError(404, `没有这个知识库：${id}（先运行发现）`);
  return kb;
}

/** Hash of the owner's direction, so a proposal knows which direction it answered. */
export function directionHash(app: App) {
  return createHash("sha256").update((larkConfig(app).knowledge?.direction ?? "").trim()).digest("hex").slice(0, 12);
}
