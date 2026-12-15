// What the wiki module adds to the core paths: its commands for another of the owner's devices, and the
// upkeep that checks pages whose originals changed and sorts loose pages into folders (upkeep.ts).
import { z } from "zod";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import type {} from "../../../kernel/peers/peer-commands.ts";

export const hooks: Partial<ModuleManifest> = {
  extends: { peerCommands: [{
    commands: {
      "wiki-restore-aliases": {
        description: "找回 Wiki 页面丢掉的旧路径：移动过的页面被重写后旧路径不再能打开，从知识库的 Git 历史里补回（现有页面占着的路径不补）；默认只列出（dryRun），dryRun: false 才写回",
        schema: z.object({ space: z.string().min(1).max(64), dryRun: z.boolean().default(true) }),
        run: async (app, a) => (await import("../store.ts")).restoreAliases(app, a.space, { dryRun: a.dryRun }),
      },
      "wiki-coverage": {
        description: "各空间重点文档已有多少份被 Wiki 引用（只读）",
        schema: z.object({}),
        run: async (app, _args, caller) => {
          const [{ coverageFor }, { listSpaces }, { hostAccount }] = await Promise.all([
            import("../coverage.ts"), import("../../../core/spaces.ts"), import("../../../kernel/identity/space-jobs.ts"),
          ]);
          const userId = caller?.user ?? hostAccount(app).userId;
          return listSpaces(app).flatMap(s => {
            const reader = coverageFor(app, s.id, userId);
            return reader ? [{ spaceId: s.id, name: s.name, ...reader.totals() }] : [];
          });
        },
      },
    },
  }] },
  // Background work only, and not on a backup-only device (main.ts returns before its loops there).
  async start({ app, background }) {
    if (!background) return;
    const [{ backupOnly }, { startWikiUpkeep }] = await Promise.all([import("../../../kernel/base/node-mode.ts"), import("../upkeep.ts")]);
    if (backupOnly(app)) return;
    return startWikiUpkeep(app);
  },
};
