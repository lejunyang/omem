// What the design module adds to the core paths' extension points, and its key of a space's settings.
// The manifest stays thin (src/app/module-list.ts): implementations are imported inside the handlers,
// except where the core path asks synchronously.
import { one } from "../../core/db.ts";
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";

export const hooks: Partial<ModuleManifest> = {
  extends: {
    // A turn of a prototype's prototyper (protos.ts): its workspace, preview and session.
    agentTurns: [{ inputKey: "uidesignProto", run: async (ctx) => (await import("../protos.ts")).runProtoTurn(ctx) }],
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
