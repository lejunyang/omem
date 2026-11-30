import { afterAll, describe, expect, it } from "vitest";
import "../src/agents/jobs.ts";
import { notifyCodeStop, STOP_WINDOW_MS, stopCause } from "../src/agents/code-stops.ts";
import { createRun, getRun } from "../src/agents/runs.ts";
import { agentRunError } from "../src/agents/types.ts";
import { all, run } from "../src/core/db.ts";
import { OWNER } from "../src/core/users.ts";
import { testApp } from "./helpers.ts";

const app = testApp();
afterAll(() => app.db.close());

const RAW = '{"type":"error","error":{"type":"rate_limit_error","message":"usage limit reached"}}';
/** What the runner throws when no backend of the coder's tier is left (runner.ts). */
const outOfQuota = () => new Error(`没有可用且确认不低于原编码档位的后端，已停止，不降档：${RAW}`, { cause: agentRunError(RAW, "quota") });
const notes = () => all<{ id: string; title: string; body: string; replaces: string | null; link: string | null }>(app.db, "select id, title, body, link, json_extract(context, '$.replaces') replaces from notifications order by rowid");

describe("telling the owner a coding round stopped", () => {
  it("classifies by what the runner already knows, through the error's causes", () => {
    expect(stopCause(outOfQuota())).toBe("quota");
    expect(stopCause(new Error("换后端也没接上", { cause: agentRunError("排队超时", "queue", true) }))).toBe("busy");
    expect(stopCause(new Error("TypeError: x is not a function"))).toBe("other");
  });

  it("says why in a sentence under the work's own name, and puts stops of the same cause into one notification", () => {
    const refund = createRun(app, { kind: "code", spaceId: "personal", title: "退款支持部分退款", input: { task: "退款", repos: ["personal"], taskMode: true }, userId: OWNER });
    const round3 = createRun(app, { kind: "code", spaceId: "personal", title: "交办第 3 轮：修改项 T2", input: { task: "T2", repos: ["personal"], continueFrom: refund.id, round: 3 }, userId: OWNER });
    const invoice = createRun(app, { kind: "code", spaceId: "personal", title: "发票导出加筛选", input: { task: "发票", repos: ["personal"], taskMode: true }, userId: OWNER });

    notifyCodeStop(app, getRun(app, round3.id), outOfQuota(), OWNER);
    const [first] = notes();
    // The requirement's name, not “交办第 3 轮：修改项 T2”; the backend's own JSON stays on the run page.
    expect(first.title).toBe("AI 额度用完，交办停下：退款支持部分退款");
    expect(first.body).toContain("额度用完了");
    expect(first.body).toContain("第 3 轮停在编码中途");
    expect(first.body).toContain("不会自己接着跑");
    expect(first.body).not.toContain("rate_limit_error");
    expect(first.link).toBe(`#/runs/${round3.id}`);

    // Another delegation stops for the same reason a moment later: the first notification is updated, not a second ping.
    notifyCodeStop(app, getRun(app, invoice.id), outOfQuota(), OWNER);
    const second = notes()[1];
    expect(second.replaces).toBe(first.id);
    expect(second.title).toBe("AI 额度用完，2 个交办停下");
    expect(second.body).toMatch(/退款支持部分退款\]\(.*\)（第 3 轮）/);
    expect(second.body).toContain("发票导出加筛选");
    expect(second.link).toBe("#/code");
    // The same work stopping again is still one line.
    notifyCodeStop(app, getRun(app, round3.id), outOfQuota(), OWNER);
    expect(notes()[2]).toMatchObject({ title: "AI 额度用完，2 个交办停下", replaces: second.id });

    // Long after, it is a new event.
    run(app.db, "update kv set value = json_set(value, '$.at', ?) where key = ?", new Date(Date.now() - STOP_WINDOW_MS - 1000).toISOString(), `code-stop:${OWNER}:quota`);
    notifyCodeStop(app, getRun(app, invoice.id), outOfQuota(), OWNER);
    expect(notes()[3]).toMatchObject({ title: "AI 额度用完，交办停下：发票导出加筛选", replaces: null });
  });

  it("gives an error it cannot classify once, with its first line", () => {
    const r = createRun(app, { kind: "code", spaceId: "personal", title: "改登录页文案", input: { task: "文案", repos: ["personal"] }, userId: OWNER });
    notifyCodeStop(app, getRun(app, r.id), new Error("在 personal 创建工作区失败：fatal: not a git repository\n    at checkout (code.ts:1)"), OWNER);
    const last = notes().at(-1)!;
    expect(last.title).toBe("编码停下：改登录页文案");
    expect(last.body).toContain("创建工作区失败");
    expect(last.body).not.toContain("at checkout");
    expect(last.replaces).toBeNull();
  });
});
