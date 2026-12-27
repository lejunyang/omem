import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, expect, it } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { configPath } from "../../../src/core/config.ts";
import { approvalStreak, reportDone, resetApprovalStreak, rungOf, setRung, suggestPromotion } from "../../../src/kernel/asks/approval-ladder.ts";
import { answerAsk, createAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { one, run } from "../../../src/core/db.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { testApp } from "../../helpers.ts";

type TestApp = Awaited<ReturnType<typeof testApp>>;
const apps: TestApp[] = [];
// A new question is shown to the owner a moment after it is created: let that finish before the library closes.
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 80));
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.approvals.tools = ["lark_write"];
  return app;
}
let n = 0;
/** One answered approval request of a tool, `minutesAgo` back. */
async function answered(app: TestApp, tool: string, approved: boolean, minutesAgo: number) {
  const ask = await createAsk(app, { userId: "owner", runId: null, conversationId: null, kind: "approval", question: `要调用 ${tool} ${++n}`, tool, args: {}, context: { handler: "test-held" } });
  await run(app.db, "update asks set status = 'answered', approved = ?, answered_at = ?, answered_by = 'owner' where id = ?", approved ? 1 : 0, new Date(Date.now() - minutesAgo * 60_000).toISOString(), ask.id);
  return ask;
}
const any = () => true;

it("keeps a tool on one rung at a time", async () => {
  const app = await setup();
  expect(rungOf(app, "lark_write")).toBe("ask");
  expect(rungOf(app, "search")).toBe("free");
  await setRung(app, "lark_write", "report");
  expect(rungOf(app, "lark_write")).toBe("report");
  expect(app.config.approvals.tools).toEqual([]);
  await setRung(app, "lark_write", "ask");
  expect([app.config.approvals.tools, app.config.approvals.report]).toEqual([["lark_write"], []]);
  await setRung(app, "lark_write", "free");
  expect(rungOf(app, "lark_write")).toBe("free");
});

it("保存失败不能放宽审批，要求先问仍立即生效", async () => {
  const app = await setup();
  const path = configPath(app.home);
  writeFileSync(path, "{");
  await expect(setRung(app, "lark_write", "report")).rejects.toMatchObject({ status: 409 });
  expect(rungOf(app, "lark_write")).toBe("ask");
  await expect(setRung(app, "lark_write", "free")).rejects.toMatchObject({ status: 409 });
  expect(rungOf(app, "lark_write")).toBe("ask");
  await expect(setRung(app, "example", "ask")).rejects.toMatchObject({ status: 409 });
  expect(rungOf(app, "example")).toBe("ask");
  expect(readFileSync(path, "utf8")).toBe("{");
});

it("counts approvals in a row back to the last refusal", async () => {
  const app = await setup();
  await answered(app, "lark_write", true, 50);
  await answered(app, "lark_write", false, 40);
  await answered(app, "lark_write", true, 30);
  await answered(app, "lark_write", true, 20);
  await answered(app, "code_git_action", false, 10);
  expect(await approvalStreak(app, "lark_write", "owner")).toBe(2);
  expect(await approvalStreak(app, "code_git_action", "owner")).toBe(0);
});

it("asks once, after enough approvals in a row, whether the tool may run and be reported; yes moves it up", async () => {
  const app = await setup();
  app.config.approvals.promoteAfter = 3;
  const last = (await seqMap([30, 20, 10], (m) => answered(app, "lark_write", true, m))).at(-1)!;
  // Two in a row is not enough; a tool that always waits is never offered; nor one that is not asked about.
  expect(await suggestPromotion(app, { tool: "lark_write", userId: "owner" }, () => false)).toBeNull();
  expect(await suggestPromotion(app, { tool: "search", userId: "owner" }, any)).toBeNull();
  app.config.approvals.promoteAfter = 4;
  expect(await suggestPromotion(app, last, any)).toBeNull();
  app.config.approvals.promoteAfter = 3;
  const q = (await suggestPromotion(app, last, any))!;
  expect(q.question).toContain("lark_write");
  expect(q.options.map((o) => o.label)).toEqual(["直接做，做完告诉我", "继续每次问我"]);
  // Not asked again within the month, whatever the answer.
  expect(await suggestPromotion(app, last, any)).toBeNull();
  await answerAsk(app, q.id, { choice: 0, by: "owner" });
  expect(rungOf(app, "lark_write")).toBe("report");
  expect((await getAsk(app, q.id)).result).toContain("直接做");
});

it("leaves the tool where it is when the owner says keep asking, or promoteAfter is 0", async () => {
  const app = await setup();
  app.config.approvals.promoteAfter = 2;
  const last = (await seqMap([20, 10], (m) => answered(app, "lark_write", true, m))).at(-1)!;
  const q = (await suggestPromotion(app, last, any))!;
  await answerAsk(app, q.id, { choice: 1, by: "owner" });
  expect(rungOf(app, "lark_write")).toBe("ask");
  await run(app.db, "delete from kv where key like 'approval_promote:%'");
  app.config.approvals.promoteAfter = 0;
  expect(await suggestPromotion(app, last, any)).toBeNull();
});

it("tells the owner what a reported call did, as something that can wait", async () => {
  const app = await setup();
  await reportDone(app, { userId: "owner", who: "助理", runId: null }, "lark_write", { command: "sheets +append", row: ["项目 A", "已完成"] }, { text: "写入 1 行", isError: false });
  const sent = (await listNotifications(app, "owner"))[0];
  expect(sent).toMatchObject({ title: "助理 已调用 lark_write", urgency: "later", reportTool: "lark_write" });
  expect(sent.body).toContain("项目 A");
  expect(sent.body).toContain("写入 1 行");
  expect((await one<{ n: number }>(app.db, "select count(*) n from notifications"))?.n).toBe(1);
});

it("restarts the approval streak after negative feedback without erasing approval history", async () => {
  const app = await setup();
  await answered(app, "lark_write", true, 20);
  await answered(app, "lark_write", true, 10);
  await answered(app, "code_git_action", true, 5);
  expect(await approvalStreak(app, "lark_write", "owner")).toBe(2);
  await resetApprovalStreak(app, "lark_write");
  expect(await approvalStreak(app, "lark_write", "owner")).toBe(0);
  expect(await approvalStreak(app, "code_git_action", "owner")).toBe(1);
  const next = await answered(app, "lark_write", true, 0);
  await run(app.db, "update asks set answered_at = ? where id = ?", new Date(Date.now() + 1000).toISOString(), next.id);
  expect(await approvalStreak(app, "lark_write", "owner")).toBe(1);
  expect((await one<{ n: number }>(app.db, "select count(*) n from asks where tool = 'lark_write'"))?.n).toBe(3);
});
