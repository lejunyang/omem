import { extend } from "../kernel/modules/extension-points.ts";
import { peopleChatsContext, readerFor, sendersOf } from "../context/sources/run-context.ts";
import { fenced } from "../kernel/runs/script-watch.ts";
import { probesText, runProbes } from "../loops/rules/probes/probes.ts";
import type { RuleAction, RuleEvent } from "../loops/rules/types.ts";
import type { MentionInfo } from "../loops/mentions/channel.ts";
import type { MentionLook } from "../loops/mentions/first-look.ts";
import type { Held } from "../loops/intake/listen-first-look.ts";

// 快看和预查常驻。各入口接手时再装入对应的处理代码。
const parts = {
  peopleChatsContext, readerFor, sendersOf, fenced, probesText, runProbes,
  rule: () => import("../loops/rules/listen/first-look.ts"),
  listen: () => import("../loops/intake/listen-first-look.ts"),
  mention: () => import("../loops/mentions/first-look.ts"),
  situation: () => import("../loops/situations/first-look.ts"),
  instances: () => import("../loops/situations/instances.ts"),
  settings: () => import("../loops/situations/settings.ts"),
  marks: () => import("../loops/situations/marks.ts"),
  steer: () => import("../loops/chat/steer.ts"),
};
declare module "../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { firstLookParts: typeof parts }
}
declare module "../kernel/agent/first-look/first-look.ts" {
  interface LookDetails {
    rule: { id: string; name: string; action: Extract<RuleAction, { type: "agent" }>; event: RuleEvent; reason: string };
    mention: MentionInfo;
    mentionLook: MentionLook;
    held: Held;
  }
}
extend("first-look", "firstLookParts", parts);
