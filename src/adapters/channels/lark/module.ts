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
  interface ModuleRunKinds { guest: true; "lark-command": true; "lark-resource-parse": true; curate: true; "kb-scout": true }
}

declare module "../../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities {
    "lark.recall": true;
    "lark.pin": true;
    "lark.rename": true;
    "lark.reception": true;
  }
}

export const larkModule: ModuleManifest = {
  id: "lark",
  label: "飞书",
  capabilities: {
    "lark.recall": ["global", "撤回机器人消息", "在自己参与的会话中，通过消息快捷操作撤回主机器人发的消息"],
    "lark.pin": ["global", "Pin 和取消 Pin", "让机器人在自己加入的群里 Pin 或取消 Pin 消息，普通群需私聊确认"],
    "lark.reception": ["global", "签名建群链接", "在账号页生成自己的链接，让拿到链接的人发起建群，由自己当群主"],
    "lark.rename": ["global", "修改群名", "让机器人修改自己加入的群的名称，普通群需私聊确认"],
  },
  modelTasks: () => [
    { id: "guest", label: "访客提问", lane: "P0", onNoJudge: "run" },
    { id: "gatekeeper", label: "访客把关", lane: "P0", onNoJudge: "run" },
    { id: "lark-command", label: "私聊指令", lane: "P0" },
    { id: "meeting", label: "会议旁听预筛", lane: "P1", onNoJudge: "run" },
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
