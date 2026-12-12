import { z } from "zod";
import { tabPlanSchema, type TabSnapshot, type TabPlan, type TabProposal, type TabStash, type ClosedTab, type TabSettings, type TabApplyResult } from "./tab-tidy.ts";
import type { TabApplyProgress, TabSelection, TabAutoState, TabTidyReason } from "./tab-tidy.ts";
const id = z.string().min(1).max(160);
const index = z.number().int().nonnegative();
const tabIds = z.array(index).max(300);
const names = z.record(z.string().regex(/^\d+$/), z.string().trim().min(1).max(60)).optional();
const stashId = { id, tabIndex: index.optional() };
/** UI 消息在后台边界校验一次；网页不能借内容脚本执行标签页操作。 */
export const tabTidyMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("omem-tabs:snapshot") }),
  z.object({ type: z.literal("omem-tabs:rule"), rule: z.enum(["duplicates", "idle", "site"]), snapshotAt: z.number().int().optional() }),
  z.object({ type: z.literal("omem-tabs:ask"), instruction: z.string().max(2000).optional() }),
  z.object({ type: z.literal("omem-tabs:ask:cancel") }),
  z.object({ type: z.literal("omem-tabs:proposal:get") }),
  z.object({ type: z.literal("omem-tabs:proposal:dismiss"), id }),
  z.object({ type: z.literal("omem-tabs:apply"), plan: tabPlanSchema, snapshotAt: z.number().int(), proposalId: id.optional(),
    selection: z.object({ tabIds, explicitTabIds: tabIds, groupTitles: names, stashNames: names }) }),
  z.object({ type: z.literal("omem-tabs:undo") }),
  z.object({ type: z.literal("omem-tabs:stash:list") }),
  z.object({ type: z.literal("omem-tabs:stash:rename"), id, name: z.string().trim().min(1).max(60) }),
  z.object({ type: z.literal("omem-tabs:stash:remove"), ...stashId }),
  z.object({ type: z.literal("omem-tabs:stash:open"), ...stashId, newWindow: z.boolean().optional(), keep: z.boolean().optional() }),
  z.object({ type: z.literal("omem-tabs:closed:list") }),
  z.object({ type: z.literal("omem-tabs:closed:open"), id }),
  z.object({ type: z.literal("omem-tabs:closed:clear") }),
  z.object({ type: z.literal("omem-tabs:settings:get") }),
  z.object({ type: z.literal("omem-tabs:settings:set"), settings: z.object({ idleDays: z.number().int().min(1).max(3650).optional(),
    autoStash: z.boolean().optional(), urls: z.enum(["redacted", "origin"]).optional(), allowAssistant: z.boolean().optional() }) }),
  z.object({ type: z.literal("omem-tabs:permission:state") }),
]);
export type TabTidyMessage = z.infer<typeof tabTidyMessageSchema>;
export type TabTidyFailure = { ok: false; reason: TabTidyReason; error: string; problems?: string[] };
export interface TabProposalState { proposal: TabProposal | null; snapshot?: TabSnapshot; pendingCount: 0 | 1; lastApply: TabApplyResult | null; auto: TabAutoState | null }
export interface TabTidyResponses {
  "omem-tabs:snapshot": { snapshot: TabSnapshot };
  "omem-tabs:rule": { plan: TabPlan; snapshot: TabSnapshot };
  "omem-tabs:ask": { proposal: TabProposal; snapshot: TabSnapshot };
  "omem-tabs:ask:cancel": { cancelled: boolean };
  "omem-tabs:proposal:get": TabProposalState;
  "omem-tabs:proposal:dismiss": { pendingCount: 0 };
  "omem-tabs:apply": { result: TabApplyResult };
  "omem-tabs:undo": { opened: number; groupMetadata?: boolean };
  "omem-tabs:stash:list": { stash: TabStash[] };
  "omem-tabs:stash:rename": { stash: TabStash[] };
  "omem-tabs:stash:remove": { stash: TabStash[] };
  "omem-tabs:stash:open": { stash: TabStash[]; opened: number; groupMetadata: boolean };
  "omem-tabs:closed:list": { closed: ClosedTab[] };
  "omem-tabs:closed:open": { closed: ClosedTab[] };
  "omem-tabs:closed:clear": { closed: ClosedTab[] };
  "omem-tabs:settings:get": { settings: TabSettings };
  "omem-tabs:settings:set": { settings: TabSettings };
  "omem-tabs:permission:state": { tabGroups: boolean; reason?: "tab_groups_permission_required" };
}
export type TabTidyReply<T extends TabTidyMessage["type"] = TabTidyMessage["type"]> = ({ ok: true } & TabTidyResponses[T]) | TabTidyFailure;
/** 统一广播只带状态摘要；完整地址仅由库清单消息在扩展页面内部读取。 */
export type TabTidyBroadcast =
  | { type: "omem-tabs:changed"; what: "proposal" | "stash" | "closed" | "settings" | "auto" | "result"; pendingCount: 0 | 1 }
  | { type: "omem-tabs:progress"; progress: TabApplyProgress };
export type { TabSelection };
