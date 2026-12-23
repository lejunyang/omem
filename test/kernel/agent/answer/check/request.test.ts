import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { requestOf } from "../../../../../src/kernel/agent/answer/check/request.ts";
import { createRun, type RunKind } from "../../../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { testApp } from "../../../../helpers.ts";

let app: App;
beforeEach(() => { app = testApp(); });
afterEach(() => app.db.close());
const of = (kind: RunKind, input: Record<string, unknown>) => requestOf(app, createRun(app, { userId: "owner", kind, title: "演示", spaceId: "personal", input }).id);

it("对方要的：对话是这一轮说的话，规则触发的是规则写的要求，访客的是他的提问；唤醒和没有人开口的是空的", () => {
  const t = createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const said = (text: string, meta = {}, role = "user") => addMessage(app, t.id, role as "user", text, undefined, meta);
  const ids = [said("发票抬头还能改吗"), said("急"), said("到点了，看看进度", { wake: true }), said("能改。", {}, "assistant")];
  expect(of("ask", { conversationId: t.id, messageIds: ids })).toBe("发票抬头还能改吗\n急");
  expect(of("ask", { conversationId: t.id, messageIds: [ids[2]] })).toBe("");
  expect(of("agent", { task: "很长的任务说明", rule: { name: "周报", wants: "每周五写一份周报" } })).toBe("每周五写一份周报");
  expect(of("guest", { text: "怎么申请退款" })).toBe("怎么申请退款");
  expect(of("agent", { task: "自己接着做" })).toBe("");
  expect(of("agent", { rule: { wants: "长".repeat(3000) } }).length).toBeLessThan(1300);
});
