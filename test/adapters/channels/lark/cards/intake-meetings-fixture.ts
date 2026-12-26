import { rmSync } from "node:fs";
import { afterEach, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { one, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { saveContext } from "../../../../../src/loops/intake/listen.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { meetingRow } from "../../../../../src/adapters/channels/lark/lark-meetings.ts";
import { setDisabledModules } from "../../../../../src/kernel/modules/switch.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  vi.useRealTimers();
  setLarkClient(null);
  setLarkCliForTests(null);
  setDisabledModules([]);
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

export async function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T11:04:45.232Z"));
  const app = await testApp();
  apps.push(app);
  app.config.timezone = "Asia/Shanghai";
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).appId = "cli_main";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  await createUser(app, { id: "member", name: "小林" });
  await createUser(app, { id: "other", name: "小李" });
  await linkIdentity(app, "member", "lark", "ou_member");
  await linkIdentity(app, "other", "lark", "ou_other");
  const requests: any[] = [];
  let sequence = 0;
  const ok = (data: unknown = {}) => ({ code: 0, data });
  setLarkClient({
    request: async (request: any) => {
      requests.push(request);
      if (request.url === "/open-apis/ephemeral/v1/send") return ok({ message_id: `message_${++sequence}` });
      return ok();
    },
    im: {
      message: {
        create: async (request: any) => { requests.push({ ...request, op: "create" }); return ok({ message_id: `message_${++sequence}` }); },
        reply: async (request: any) => { requests.push({ ...request, op: "reply" }); return ok({ message_id: `message_${++sequence}` }); },
        patch: async (request: any) => { requests.push({ ...request, op: "patch" }); return ok(); },
      },
      chatMembers: { get: async () => ok({ items: [{ member_id: "ou_owner" }], has_more: false }) },
    },
  }, "ou_bot", "小助理");
  setLarkCliForTests(async () => ({ ok: true, data: {} }));
  const c = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A", chats: ["oc_a"], brief: { handle: ["上线讨论"], skip: ["闲聊"], valid: "有依据", at: "2026-12-13T10:00:00Z" }, knobs: { reply: "draft", promoteAfter: 3 } });
  await run(app.db, "insert into lark_meetings(meeting_id,meeting_no,topic,status,started_at,updated_at,chat_id,chat_name,started_by,context_id) values('m_a','123456789','方案评审','seen',?,?,'oc_a','项目 A 群','小王',?)", new Date().toISOString(), new Date().toISOString(), c.id);
  const row = (await meetingRow(app, "m_a"))!;
  const d = { kind: "question" as const, meetingId: "m_a", topic: "方案评审", bot: "main", botName: "小助理", runId: "", asker: "小王", question: "上线时间定了吗？", answer: "定在周一。" };
  const inter = async (handler: string) => (await one<{ id: string; message_id: string; payload: string }>(app.db, "select id,message_id,payload from card_interactions where purpose='ask' and (select json_extract(context,'$.handler') from asks where id=json_extract(card_interactions.payload,'$.askId'))=? order by created_at desc,rowid desc limit 1", handler))!;
  const click = async (handler: string, action: string, operator = "ou_owner", form?: Record<string, unknown>) => handleCardAction(app, { operator: { open_id: operator }, context: { open_message_id: (await inter(handler)).message_id }, action: { value: { action }, ...(form ? { name: "submit", form_value: form } : {}) } }, async () => "小林");
  return { app, c, row, d, requests, inter, click };
}
