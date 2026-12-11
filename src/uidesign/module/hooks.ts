// What the design module adds to the core paths' extension points, and its key of a space's settings.
// The manifest stays thin (src/app/module-list.ts): implementations are imported inside the handlers,
// except where the core path asks synchronously.
import { one } from "../../core/db.ts";
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import type { TurnStart } from "../fix.ts";
import { hasSpaceSpec } from "../spec.ts";

export const hooks: Partial<ModuleManifest> = {
  extends: {
    // A turn of a prototype's prototyper (protos.ts): its workspace, preview and session.
    agentTurns: [{ inputKey: "uidesignProto", run: async (ctx) => (await import("../protos.ts")).runProtoTurn(ctx) }],
    // A style-only delegation (fix.ts): each coding turn is held to the repository's fixPaths; a turn that
    // changed files outside them is undone and done again, twice in a row and the delegation stops.
    codeTurnGuards: [{
      inputKey: "uidesignFix",
      memberSandbox: true,
      reviewOnce: "只改样式的交办：最轻的一档，整批只评审一次",
      start: async (worktrees) => (await import("../fix.ts")).turnStart(worktrees),
      after: async (app, rootRunId, start) => {
        const fix = await import("../fix.ts");
        const turn = start as TurnStart;
        const outside = fix.outsidePaths(turn, fix.fixOf(app, rootRunId)!.paths);
        if (!outside.length) {
          fix.clearStrikes(app, rootRunId);
          return null;
        }
        const strike = fix.strikeTurn(app, rootRunId, turn, outside);
        const status = `这一轮改了允许范围以外的文件（${outside.flatMap((o) => o.files).slice(0, 5).join("、")}），改动已回退${strike.stop ? "；连续越界，交办停下" : "，让编码 Agent 重做"}`;
        return strike.stop ? { status, stop: strike.stop } : { status, retry: strike.retry! };
      },
    }],
    // A repository changed whose space names a design spec, by default or for some folders (spec.ts): the interface check may join.
    reviewFacts: [{
      key: "change.uiSpec",
      label: "仓库有界面设计规范",
      help: "有改动的仓库里，至少一个所在的空间指定了界面设计规范（空间设置 uidesign.spec 或按目录、页面的 uidesign.specs，仓库没设时看所属空间）。",
      compute: (app, spaces) => spaces.some((space) => hasSpaceSpec(app, space)),
    }],
    // A prototype being made or looked at keeps its workspace and dev server (protos.ts `holder_run_id`).
    workspaceHolders: [(app, runId) => !!one(app.db, "select 1 from uidesign_protos where holder_run_id=? and status in ('drafting','review')", runId)],
    // A reply in Feishu under a prototype version's message is a comment on that version (comments.ts).
    replyClaims: [{
      owns: async (app, at) => !!(await import("../comments.ts")).versionOfLarkMessage(app, at.parentId, at.rootId),
      take: async (app, reply) => {
        const images = await reply.images();
        return !!(await (await import("../comments.ts")).larkReplyComment(app, { ...reply, images }));
      },
    }],
    // A plugin's ctx.saveProbe (plugins/figma reads a frame as a page tree) keeps it for the checks.
    pluginProbe: [async (app, call, probe) => (await import("../probe-store.ts")).savePluginProbe(app, call, probe)],
  },
};
