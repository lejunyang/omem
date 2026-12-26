import { seqMap } from "../../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { run } from "../../../../../src/core/db.ts";
import { setDisabledModules } from "../../../../../src/kernel/modules/switch.ts";
import { extensions } from "../../../../../src/kernel/modules/extension-points.ts";
import { demoChatName } from "../../../../../src/adapters/remote/demo-points.ts";
import { doubaoSender } from "../../../../../src/adapters/backends/doubao/send-points.ts";
import { groupName } from "../../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import * as send from "../../../../../src/adapters/channels/lark/messages/doubao-send.ts";
import "../../../../../src/adapters/channels/lark/hooks/doubao.ts";
import { testApp } from "../../../../helpers.ts";

let app: App;
beforeEach(async () => {
  app = await testApp();
  const at = new Date().toISOString();
  await run(app.db, "insert into lark_cursors(chat_id,name,chat_mode,last_time,last_ids,updated_at) values(?,?,?,?,?,?)", "oc_cursor", "项目 A 值班群", "group", 0, "[]", at);
  await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,meta,captured_at,updated_at) values(?,'personal','chat',?,?,'h','[10:00] 小王: 好的','{}',?,?)", "s_chat", "lark:oc_source", "示例商城 · 退款改造", at, at);
});
afterEach(() => {
  setDisabledModules([]);
  vi.restoreAllMocks();
  app.db.close();
});

it("演示时间线的群名经扩展点，和直接调 groupName 相同：采集记下的群名、材料标题、群 id", async () => {
  const ids = ["oc_cursor", "oc_source", "oc_unknown"];
  expect(await seqMap(ids, (id) => demoChatName(app, "lark", id))).toEqual(["项目 A 值班群", "示例商城 · 退款改造", "oc_unknown"]);
  expect(await seqMap(ids, (id) => demoChatName(app, "lark", id))).toEqual(await seqMap(ids, (id) => groupName(app, id)));
});

it("飞书模块关着时演示时间线的群名就是群 id，别的渠道也没有处理者", async () => {
  expect(await demoChatName(app, "telegram", "oc_cursor")).toBe("oc_cursor");
  setDisabledModules(["lark"]);
  expect(extensions("demoChatNames")).toEqual([]);
  expect(await demoChatName(app, "lark", "oc_cursor")).toBe("oc_cursor");
  setDisabledModules([]);
  expect(await demoChatName(app, "lark", "oc_cursor")).toBe("项目 A 值班群");
});

it("豆包的试发扩展点只有 selfTest，转给飞书的 doubaoSelfTest；飞书模块关着时没有处理者", async () => {
  const sender = doubaoSender()!;
  expect(Object.keys(sender).sort()).toEqual(["channel", "selfTest"]);
  const result = { outcome: "verified", ok: true, report: "ok", sessionId: "S1", appId: "cli_bot", messageId: "om_1", body: "omem 测试", line: "经豆包发出，已在私聊里核对" } as const;
  const self = vi.spyOn(send, "doubaoSelfTest").mockResolvedValue(result);
  await expect(sender.selfTest(app)).resolves.toBe(result);
  expect(self).toHaveBeenCalledWith(app);
  setDisabledModules(["lark"]);
  expect(doubaoSender()).toBeNull();
});
