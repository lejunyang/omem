import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { tools } from "./module/tools.ts";
import { http } from "./module/http.ts";
import { consumers } from "./module/consumers.ts";
import { data } from "./module/data.ts";
import { start } from "./module/start.ts";
import { cli } from "./module/cli.ts";
import { larkModuleConfig } from "./module/config.ts";

// Names that came from the core lists unchanged (queued runs, the owner's own kb-scout text and schedule rows keep them).
declare module "../../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { curator: true; "kb-scout": true }
}
declare module "../../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { guest: true; "lark-command": true; "lark-resource-parse": true; curate: true; "kb-scout": true; "lark-guest-trial": true }
}

declare module "../../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities {
    "lark.recall": true;
    "lark.pin": true;
    "lark.notifications.edit": true;
    "lark.rename": true;
    "lark.reception": true;
  }
}

export const larkModule: ModuleManifest = {
  id: "lark",
  label: "飞书",
  capabilities: {
    "lark.notifications.edit": ["space", "刷新事项卡片", "重新渲染原来发给自己的飞书事项卡片，不能改收件人。", { explicitOnly: true, denyOnMirror: true }],
    "lark.recall": ["global", "撤回机器人消息", "在自己也在的会话里，用消息快捷操作撤回主机器人发的消息。只有主人能给。"],
    "lark.pin": ["global", "Pin 和取消 Pin", "让机器人在自己也在的群里 Pin 或取消 Pin 消息，普通群要先私聊确认。只有主人能给。"],
    "lark.reception": ["global", "签名建群链接", "在账号页生成自己的链接，拿到链接的人可以发起建群，群主是他自己。只有主人能给。"],
    "lark.rename": ["global", "修改群名", "让机器人改自己也在的群的名字，普通群要先私聊确认。只有主人能给。"],
  },
  modelTasks: () => [
    { id: "guest", label: "访客提问", lane: "P0", onNoJudge: "run" },
    { id: "gatekeeper", label: "访客把关", lane: "P0", onNoJudge: "run" },
    { id: "lark-guest-trial:guest", label: "访客试答", lane: "P2" },
    { id: "lark-command", label: "私聊指令", lane: "P0" },
    { id: "lark-group-name", label: "给签名建的群起名", lane: "P2" },
    { id: "meeting", label: "会上这一段要不要听", lane: "P1", onNoJudge: "run" },
    { id: "curate:curator", label: "筛选关注群", lane: "P3" },
    { id: "kb-scout:kb-scout", label: "知识库筛选", lane: "P3" },
  ],
  adopts: {
    roles: ["curator", "kb-scout"],
    runKinds: ["guest", "lark-command", "lark-resource-parse", "curate", "kb-scout"],
    schedules: ["lark-curate", "lark-docs-watch", "lark-readers", "lark-poll", "lark-kb-discover", "lark-kb-read"],
  },
  roles: ["curator", "kb-scout"].map(name => ({ name, file: new URL(`./roles/${name}.md`, import.meta.url), group: "intake", upkeep: true })),
  askHandlers: ["lark-capture-policies"],
  consumers,
  config: larkModuleConfig,
  channelSetup: async (app, out) => (await import("./module/setup.ts")).prepareLarkSetup(app, out),
  ...tools, ...http, ...data, ...start, ...cli,
};
