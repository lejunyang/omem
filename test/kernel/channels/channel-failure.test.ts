import { expect, it } from "vitest";
import { failureReply } from "../../../src/kernel/channels/common.ts";
import { all } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";

const log = "成员没登录 示例后端；示例后端：本人额度紧张（1440m 已用完）";

it("a failed turn's account log reaches only the owner, never a group or a member", async () => {
  const app = await testApp();
  try {
    expect(await failureReply(app, "r1", log, { userId: "owner", text: "x", isGroup: false })).toBe(`处理失败：${log}`);
    const group = await failureReply(app, "r2", log, { userId: "owner", text: "x", isGroup: true });
    expect(group).not.toContain("额度");
    expect(group).toContain("私下发给你");
    const member = await failureReply(app, "r3", log, { text: "x", userId: "u_member", isGroup: false });
    expect(member).not.toContain("额度");
    expect(member).toContain("已经告诉");
    const sent = await all<{ body: string }>(app.db, "select body from notifications order by id");
    expect(sent.map(n => n.body)).toEqual([expect.stringContaining(log), expect.stringContaining(log)]);
  } finally {
    app.db.close();
  }
});
