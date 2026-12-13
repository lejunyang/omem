import type { ModuleManifest } from "../../../../kernel/modules/manifest.ts";
import { bound } from "./bound.ts";

// Kept from the core list they came from (kernel/runs/scheduler.ts DEFAULTS): `previous` names the crons a
// default used to have, so a stored row still on one of them moves to the staggered one.
type LarkSchedule = NonNullable<ModuleManifest["schedules"]>[number] & { previous?: string[] };

const schedule = (id: string, cron: string, enabled: boolean, label: string, previous?: string[]): LarkSchedule => ({
  id, kind: id, cron, enabled, label, ...(previous ? { previous } : {}),
  run(app, s) {
    const run = bound.schedules?.[id];
    if (!run) throw new Error(`飞书模块的实现还没加载（src/app/module-code.ts），定时任务 ${id} 用不了`);
    return run(app, s);
  },
});

const schedules: LarkSchedule[] = [
  schedule("lark-curate", "15 9 * * 1", false, "每周按设定方向筛选值得关注的飞书群（需要填写方向）"),
  schedule("lark-docs-watch", "40 4 * * *", true, "检查飞书文档有没有更新：上次修改后 7 天、1 个月、3 个月、半年、一年各查一次，有修改才重新读（没有飞书文档时什么都不做）"),
  schedule("lark-readers", "3-59/10 * * * *", true, "同步谁能看飞书来的材料：群成员名单、文档是否对全公司公开、连了飞书的成员对其余文档的阅读权限，一批一批地刷新（成员据此读到记在别人空间里的群和文档）", ["*/10 * * * *"]),
  schedule("lark-poll", "6-59/10 * * * *", false, "采集飞书消息（全部或已订阅的会话，含附件和文档）、日程和妙记（只读）；被监听的群交给处理 Agent", ["*/10 * * * *"]),
  schedule("lark-kb-discover", "20 2 * * 0", true, "每周列出能看到的飞书知识库：新出现的浅读一层目录，交给助理按本人写的方向提归属建议（只读；lark-cli 没有本人登录时什么都不做）"),
  schedule("lark-kb-read", "30 2 * * *", true, "每晚从已归入空间的飞书知识库读一批文档，再把读到还没整理的交一批给整理：篇数和读取节奏在设置 → 采集 → 飞书知识库里设（选了全天持续读时这里只整理），空间里已有的不重复读（没有归入的知识库时什么都不做）"),
];

/** Run kinds and schedules that came from the core under their old names (module.ts `adopts`). */
export const data = {
  runKinds: {
    // A guest's question to the bot (bot/lark-guest.ts).
    guest: async (ctx) => (await import("../bot/lark-guest.ts")).guestRun(ctx),
    // The owner's commands in one-to-one chats (bot/lark-commands.ts).
    "lark-command": async (ctx) => (await import("../bot/lark-commands.ts")).commandRun(ctx),
    "lark-resource-parse": async (ctx) => (await import("../docs/lark-resource-parse.ts")).parseLarkResource(ctx),
    curate: async (ctx) => (await import("./bind.ts")).curateRun(ctx),
    // Where a knowledge base belongs (docs/lark-knowledge.ts).
    "kb-scout": async (ctx) => (await import("../docs/lark-knowledge.ts")).scoutRun(ctx),
  },
  schedules,
} satisfies Partial<ModuleManifest>;
