// What the design module adds to the core paths' extension points, and its key of a space's settings.
// The manifest stays thin (src/app/module-list.ts): implementations are imported inside the handlers,
// except where the core path asks synchronously.
import { one } from "../../core/db.ts";
import { previewMockSettingsSchema } from "../../core/spaces.ts";
import { HttpError, sameJson } from "../../core/util.ts";
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import type { TurnStart } from "../fix.ts";
import { checkFixPaths, checkPlayground, checkRepoProto } from "../repo-proto.ts";
import { hasSpaceSpec } from "../spec.ts";
import { checkSpecScopes } from "../spec-scope.ts";

/** A space's `uidesign` settings, each part checked when it changes and stored cleaned. */
function normalizeSpaceSettings(next: unknown, prev: unknown): unknown {
  const part = (v: unknown, key: string) => (v as Record<string, unknown> | undefined)?.[key];
  let out = next;
  const check = (key: string, clean: (v: unknown) => unknown, wrong: string, empty: unknown[] = [undefined, null]) => {
    const v = part(next, key);
    if (empty.includes(v) || sameJson(v, part(prev, key))) return;
    try {
      out = { ...(out as object), [key]: clean(v) };
    } catch (e) {
      throw new HttpError(400, `${wrong}：${(e as Error).message}`);
    }
  };
  // A repository's prototype conventions (repo-proto.ts).
  check("repoProto", checkRepoProto, "原型约定有误");
  // The prototype workspace for standalone pages (playground.ts).
  check("playground", checkPlayground, "原型工作区设置有误", [undefined, null, ""]);
  // Where a style-only delegation may change files (fix.ts).
  check("fixPaths", checkFixPaths, "只改样式的路径有误");
  // Other specs for some folders or pages (spec.ts); a spec not in the library yet is let through.
  check("specs", checkSpecScopes, "按目录或页面用的设计规范有误");
  // Mock data for a prototype's preview (preview-mock.ts).
  const mock = part(next, "previewMock");
  if (mock != null && !sameJson(mock, part(prev, "previewMock"))) {
    const parsed = previewMockSettingsSchema.safeParse(mock);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HttpError(400, `预览 Mock 设置有误：uidesign.previewMock${issue.path.length ? "." + issue.path.join(".") : ""}：${issue.message}`);
    }
    out = { ...(out as object), previewMock: parsed.data };
  }
  return out;
}

export const hooks: Partial<ModuleManifest> = {
  spaceSettings: { normalize: normalizeSpaceSettings },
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
