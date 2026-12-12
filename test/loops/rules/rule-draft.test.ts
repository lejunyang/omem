import { afterEach, describe, expect, it, vi } from "vitest";
import { askModel } from "../../../src/kernel/agent/backends/oneshot.ts";
import { draftRule } from "../../../src/loops/rules/compile.ts";
import { testRule } from "../../../src/loops/rules/engine.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import { run } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";

vi.mock("../../../src/kernel/agent/backends/oneshot.ts", async (original) => ({ ...await original<typeof import("../../../src/kernel/agent/backends/oneshot.ts")>(), askModel: vi.fn() }));
const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.db.close();
  vi.resetAllMocks();
});

describe("rule drafts", () => {
  it("起草和试用都用发起人的模型，其他会话不会进入判断", async () => {
    const app = testApp(); apps.push(app);
    const id = createUser(app, { id: "reader", name: "小林" }).id;
    linkIdentity(app, id, "lark", "ou_reader");
    const rule = { name: "退款提醒", description: "退款", trigger: { event: "message" }, judge: "ai", judgeWith: "general", actions: [{ type: "notify" }] } as const;
    vi.mocked(askModel).mockResolvedValueOnce(JSON.stringify(rule)).mockResolvedValueOnce(JSON.stringify({ match: true, reason: "有退款" }));
    const draft = await draftRule(app, id, "有退款时提醒我");
    expect(draft.error).toBeUndefined();
    run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values(?,?,?)", "oc_allowed", id, new Date().toISOString());
    for (const chat of ["oc_allowed", "oc_other"]) {
      run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,msg_type,content,create_ms,resources,reactions,mentions) values(?,?,?,?,?,?,?,?,?,?)",
        "om_" + chat, chat, "小林", "app", "text", "退款 " + chat, Date.now() - 1000, "{}", "[]", "[]");
    }
    expect(await testRule(app, id, draft.rule!, { ai: true })).toMatchObject({ checked: 1, matches: [{ messageId: "om_oc_allowed" }] });
    const calls = vi.mocked(askModel).mock.calls;
    expect(calls.map(c => c[2]?.userId)).toEqual([id, id]);
    expect(calls[1][1]).toContain("oc_allowed");
    expect(calls[1][1]).not.toContain("oc_other");
  });

  it("accepts conditional confirmation as one editable, disabled rule", async () => {
    const app = testApp(); apps.push(app);
    const confirm = { field: "meeting.participantCount", op: "gte", value: "30" };
    vi.mocked(askModel).mockResolvedValue(JSON.stringify({ name: "入会机器人", trigger: { event: "meeting" }, actions: [{ type: "meeting-bot", confirm }] }));
    const draft = await draftRule(app, "owner", "当我进入会议时，自动拉我的机器人进来，若人数大于等于30人，则先发卡片问我，否则直接拉进来");
    expect(draft.error).toBeUndefined();
    expect(draft.rule).toMatchObject({ enabled: false, conditions: null, trigger: { event: "meeting" }, actions: [{ type: "meeting-bot", confirm }] });
  });

  it.each([
    [{ error: "不支持这类要求" }, "不支持这类要求"],
    [{ rules: [] }, "缺少规则名称、动作清单"],
  ])("explains incomplete model output without exposing schema internals", async (response, message) => {
    const app = testApp(); apps.push(app);
    vi.mocked(askModel).mockResolvedValue(JSON.stringify(response));
    expect(await draftRule(app, "owner", "会议规则")).toMatchObject({ error: expect.stringContaining(message) });
  });
});
