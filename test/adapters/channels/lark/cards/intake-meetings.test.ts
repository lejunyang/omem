import { readFileSync } from "node:fs";
import { describe, expect, it, vi, afterEach } from "vitest";
import { setup } from "./intake-meetings-fixture.ts";
import { renderIntakeCard } from "../../../../../src/adapters/channels/lark/cards/renderers/intake-meetings.ts";
import { answerAsk, getAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { listenMeetingQuestion, postIntakeQuestion, ownerMeetingsWanted, considerMeeting } from "../../../../../src/loops/intake/listen-meetings.ts";
import { meetingAnswerQuestion, considerLines } from "../../../../../src/loops/intake/meeting-answers.ts";
import * as meetings from "../../../../../src/adapters/channels/lark/lark-meetings.ts";
import { all, run } from "../../../../../src/core/db.ts";
import { setDisabledModules } from "../../../../../src/kernel/modules/switch.ts";

const fixtures = JSON.parse(readFileSync(new URL("./intake-meetings-fixtures.json", import.meta.url), "utf8")) as { purpose: string; data: Record<string, unknown>; expected: Record<string, unknown> }[];
afterEach(() => vi.restoreAllMocks());
describe("会议提问", () => {
  fixtures.filter(f => !f.purpose.startsWith("watch-")).forEach((f, i) => it(`旧卡 JSON 对照 ${i + 1}：${f.purpose}`, () => {
    expect(renderIntakeCard(f.purpose, f.data)).toEqual(f.expected);
  }));
  it("会议确认保留仅本人可见、拒绝其他用户，并且重复和并发回答只做一次", async () => {
    const t = setup();
    const join = vi.spyOn(meetings, "startListenPlan").mockResolvedValue("已把 小助理 拉进会议");
    await postIntakeQuestion(t.app, listenMeetingQuestion("owner", t.c, t.row), "oc_a");
    const id = JSON.parse(t.inter("listen-meeting").payload).askId;
    expect(getAsk(t.app, id).answerers).toEqual(["owner"]);
    expect(listAsks(t.app, { userId: "owner" })).toEqual([]);
    expect(t.requests.find(r => r.url === "/open-apis/ephemeral/v1/send").data).toMatchObject({ chat_id: "oc_a", open_id: "ou_owner" });
    expect((await t.click("listen-meeting", "join", "ou_other")).toast.content).toContain("只有");
    await expect(answerAsk(t.app, id, { choice: 0, by: "other" })).rejects.toMatchObject({ status: 403 });
    const results = await Promise.all([t.click("listen-meeting", "join"), t.click("listen-meeting", "join")]);
    expect(JSON.stringify(results)).toContain("已把 小助理 拉进会议");
    expect(join).toHaveBeenCalledTimes(1);
    expect(all(t.app.db, "select id from reply_samples where context_id=?", t.c.id)).toHaveLength(1);
    expect((await t.click("listen-meeting", "join")).toast.content).toContain("已经处理过了");
  });
  it("入会失败后提问仍可答；第二次成功；过期后不入会", async () => {
    const t = setup();
    const join = vi.spyOn(meetings, "startListenPlan").mockRejectedValueOnce(new Error("入会失败")).mockResolvedValue("已把 小助理 拉进会议");
    await postIntakeQuestion(t.app, listenMeetingQuestion("owner", t.c, t.row), null);
    const id = JSON.parse(t.inter("listen-meeting").payload).askId;
    expect((await t.click("listen-meeting", "join")).toast.type).toBe("error");
    expect(getAsk(t.app, id).status).toBe("pending");
    expect(JSON.stringify(await t.click("listen-meeting", "join"))).toContain("已把 小助理 拉进会议");
    expect(join).toHaveBeenCalledTimes(2);
    await postIntakeQuestion(t.app, listenMeetingQuestion("owner", t.c, t.row), null);
    run(t.app.db, "update lark_meetings set status='ended',ended_at=? where meeting_id='m_a'", new Date().toISOString());
    expect(JSON.stringify(await t.click("listen-meeting", "join"))).toContain("会议已经结束");
    expect(join).toHaveBeenCalledTimes(2);
  });
  it("会中草稿在本人私聊，回答后只发一次，保留机器人身份", async () => {
    const t = setup();
    run(t.app.db, "update lark_meetings set status='listening' where meeting_id='m_a'");
    const post = vi.spyOn(meetings, "sendMeetingMessage").mockResolvedValue(undefined);
    await postIntakeQuestion(t.app, meetingAnswerQuestion("owner", t.d), null);
    expect(t.requests.find(r => r.op === "create").data.receive_id).toBe("ou_owner");
    const result = await t.click("meeting-answer", "send");
    expect(JSON.stringify(result)).toContain("已发到会里");
    await t.click("meeting-answer", "send");
    expect(post).toHaveBeenCalledExactlyOnceWith(t.app, "m_a", "main", "定在周一。");
  });
  it("飞书模块关闭时不取会议、不投递提问、不处理会议事件", async () => {
    const t = setup();
    setDisabledModules(["lark"]);
    expect(ownerMeetingsWanted(t.app)).toBe(false);
    expect(await considerMeeting(t.app, "m_a")).toBeNull();
    expect(await postIntakeQuestion(t.app, listenMeetingQuestion("owner", t.c, t.row), "oc_a")).toBeNull();
    await considerLines(t.app, t.row, { answer: true }, [], [], new Set(), { ids: new Set(), name: null });
    expect(t.requests).toHaveLength(0);
    expect(all(t.app.db, "select id from asks")).toHaveLength(0);
  });
});
