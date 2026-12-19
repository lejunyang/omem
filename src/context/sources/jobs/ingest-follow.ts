import type { RunContext } from "../../../kernel/agent/run/runs.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { ITEM_ROLE } from "../../items/item-role.ts";

export type Reading = { sourceId: string; from: number; to: number; version: string };

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    ingestFollow: (ctx: RunContext, userId: string, spaces: string[], reading: Reading[], copyLines?: Record<string, number[]>) => Promise<{
      briefs(): Promise<string[]>;
      finish(notHere: Set<string>): Promise<void>;
    } | undefined>;
  }
}

/** 预判跳过时只交接进度。要读时才取事项现状、技能副本和角色的模型设置。 */
export async function prepareIngestFollow(ctx: RunContext, userId: string, spaces: string[], reading: Reading[], copyLines: Record<string, number[]> | undefined, skipped: boolean) {
  const { app } = ctx;
  if (!contextActive("items") || !contextActive("skills") || !app.config.flows.follow.enabled) return;
  const [prepare] = extensions("ingestFollow");
  const follow = await prepare?.(ctx, userId, spaces, reading, copyLines);
  if (!follow) return;
  if (skipped) return follow.finish(new Set());
  const { roles, roleGroups, roleModels } = app.config.agents;
  const profileRole = roles[ITEM_ROLE] || roleGroups[ITEM_ROLE] || roleModels[ITEM_ROLE] ? ITEM_ROLE : undefined;
  return {
    options: { ingestItems: await follow.briefs(), addTools: ["note_item_change"], profileRole },
    finish: follow.finish,
  };
}
