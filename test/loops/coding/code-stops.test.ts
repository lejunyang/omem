import { afterAll, describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { markOutOfQuota } from "../../../src/kernel/agent/backends/capacity.ts";
import { CodingStopped } from "../../../src/loops/coding/code-recovery.ts";
import { noteCodeResumed, noteCodeSwitched, notifyCodeStop, QUOTA_WAITS, quotaPlan, STOP_WINDOW_MS, stopCause } from "../../../src/loops/coding/code-stops.ts";
import { createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { agentRunError } from "../../../src/kernel/agent/types.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { OWNER } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());

const RAW = '{"type":"error","error":{"type":"rate_limit_error","message":"usage limit reached"}}';
/** What the runner throws when no backend of the coder's tier is left (runner.ts). */
const outOfQuota = () => new Error(`没有可用且确认不低于原编码档位的后端，已停止，不降档：${RAW}`, { cause: agentRunError(RAW, "quota") });
const notes = () => all<{ id: string; title: string; body: string; replaces: string | null; link: string | null; urgency: string | null; tone: string | null; held: number | null }>(app.db,
  "select id, title, body, link, json_extract(context, '$.replaces') replaces, json_extract(context, '$.urgency') urgency, json_extract(context, '$.tone') tone, json_extract(context, '$.held') held from notifications order by rowid");
const work = async (title: string, round?: number) => {
  const root = await createRun(app, { kind: "code", spaceId: "personal", title, input: { task: title, repos: ["personal"], taskMode: true }, userId: OWNER });
  return round ? await createRun(app, { kind: "code", spaceId: "personal", title: `交办第 ${round} 轮：修改项 T2`, input: { task: "T2", repos: ["personal"], continueFrom: root.id, round }, userId: OWNER }) : root;
};

describe("telling the owner a coding round stopped", () => {
  it("classifies by what the runner already knows, through the error's causes", () => {
    expect(stopCause(outOfQuota())).toBe("quota");
    expect(stopCause(new Error("换后端也没接上", { cause: agentRunError("排队超时", "queue", true) }))).toBe("busy");
    expect(stopCause(new Error("TypeError: x is not a function"))).toBe("other");
  });

  it("says why in a sentence under the work's own name, and puts stops of the same cause into one notification", async () => {
    const refund = await createRun(app, { kind: "code", spaceId: "personal", title: "退款支持部分退款", input: { task: "退款", repos: ["personal"], taskMode: true }, userId: OWNER });
    const round3 = await createRun(app, { kind: "code", spaceId: "personal", title: "交办第 3 轮：修改项 T2", input: { task: "T2", repos: ["personal"], continueFrom: refund.id, round: 3 }, userId: OWNER });
    const invoice = await createRun(app, { kind: "code", spaceId: "personal", title: "发票导出加筛选", input: { task: "发票", repos: ["personal"], taskMode: true }, userId: OWNER });

    await notifyCodeStop(app, await getRun(app, round3.id), outOfQuota(), OWNER);
    const [first] = await notes();
    // The requirement's name, not “交办第 3 轮：修改项 T2”; the backend's own JSON stays on the run page.
    expect(first.title).toBe("AI 额度用完，交办停下：退款支持部分退款");
    expect(first.body).toContain("额度用完了");
    expect(first.body).toContain("第 3 轮停在编码中途");
    expect(first.body).toContain("停着等你，额度恢复后不会自己接着跑");
    expect(first).toMatchObject({ urgency: "normal", tone: "warning" });
    expect(first.body).not.toContain("rate_limit_error");
    expect(first.link).toBe(`#/runs/${round3.id}`);

    // Another delegation stops for the same reason a moment later: the first notification is updated, not a second ping.
    await notifyCodeStop(app, await getRun(app, invoice.id), outOfQuota(), OWNER);
    const second = (await notes())[1];
    expect(second.replaces).toBe(first.id);
    expect(second.title).toBe("AI 额度用完，2 个交办停下");
    expect(second.body).toMatch(/退款支持部分退款\]\(.*\)（第 3 轮）/);
    expect(second.body).toContain("发票导出加筛选");
    expect(second.link).toBe("#/code");
    // The same work stopping again is still one line.
    await notifyCodeStop(app, await getRun(app, round3.id), outOfQuota(), OWNER);
    expect((await notes())[2]).toMatchObject({ title: "AI 额度用完，2 个交办停下", replaces: second.id });

    // Long after, it is a new event.
    await run(app.db, "update kv set value = json_set(value, '$.at', ?) where key = ?", new Date(Date.now() - STOP_WINDOW_MS - 1000).toISOString(), `code-stop:${OWNER}:quota`);
    await notifyCodeStop(app, await getRun(app, invoice.id), outOfQuota(), OWNER);
    expect((await notes())[3]).toMatchObject({ title: "AI 额度用完，交办停下：发票导出加筛选", replaces: null });
  });

  it("gives an error it cannot classify once, with its first line", async () => {
    const r = await createRun(app, { kind: "code", spaceId: "personal", title: "改登录页文案", input: { task: "文案", repos: ["personal"] }, userId: OWNER });
    await notifyCodeStop(app, await getRun(app, r.id), new Error("在 personal 创建工作区失败：fatal: not a git repository\n    at checkout (code.ts:1)"), OWNER);
    const last = (await notes()).at(-1)!;
    expect(last.title).toBe("编码停下：改登录页文案");
    expect(last.body).toContain("创建工作区失败");
    expect(last.body).not.toContain("at checkout");
    expect(last.replaces).toBeNull();
  });

  it("puts 重试 on the card of such a stop, which waits until the round has really stopped", async () => {
    const r = await createRun(app, { kind: "code", spaceId: "personal", title: "改结算页文案", input: { task: "文案", repos: ["personal"] }, userId: OWNER });
    await run(app.db, "update runs set status = 'running' where id = ?", r.id);
    await notifyCodeStop(app, await getRun(app, r.id), new Error("Internal error: Execution could not be confirmed stopped."), OWNER);
    const askId = (await one<{ askId: string }>(app.db, "select json_extract(context, '$.askId') askId from notifications order by rowid desc limit 1"))!.askId;
    const ask = await getAsk(app, askId);
    expect(ask.options.map((o) => o.label)).toEqual(["重试", "先不管"]);
    expect(ask.ui?.links?.[0]?.text).toBe("看运行记录");
    expect(ask.question).toContain("点“重试”");
    await expect(answerAsk(app, askId, { choice: 0, by: OWNER })).rejects.toThrow("还没完全停下");
    await expect(answerAsk(app, askId, { choice: 0, by: "u_someone" })).rejects.toThrow("只有交办的人");
    await run(app.db, "update runs set status = 'failed' where id = ?", r.id);
    await answerAsk(app, askId, { choice: 0, by: OWNER });
    await new Promise((ok) => setTimeout(ok, 50));
    expect((await getAsk(app, askId)).result).toMatch(/^(已接着做|没能重试)/);
  });

  describe("a spent quota, by the owner's setting (agents.autoAdvance.codeOnQuota)", () => {
    // Whole minutes from now: the host's record of a spent account is read against the real clock.
    const at = Math.floor(Date.now() / 60_000) * 60_000;
    const iso = (minutes: number) => new Date(at + minutes * 60_000).toISOString();
    const stopped = (backAt?: string) => new CodingStopped(`没有可用且确认不低于原编码档位的后端，已停止，不降档：${RAW}`, agentRunError(RAW, "quota"), backAt);

    it("stops for the owner when set to, and for anything that is not a quota", async () => {
      const r = await getRun(app, (await work("订单导出")).id);
      app.config.agents.autoAdvance.codeOnQuota = "stop";
      expect(await quotaPlan(app, r, stopped(iso(240)), at)).toBeNull();
      app.config.agents.autoAdvance.codeOnQuota = "wait";
      expect(await quotaPlan(app, r, new Error("换后端也没接上", { cause: agentRunError("排队超时", "queue", true) }), at)).toBeNull();
      expect(await quotaPlan(app, r, new Error("TypeError: x is not a function"), at)).toBeNull();
    });

    it("waits until the first backend is due back, never at once, and gives up after a few waits in a row", async () => {
      app.config.agents.autoAdvance.codeOnQuota = "wait";
      const r = await work("订单导出加字段");
      // What the runner saw: a minute past it, for the provider's clock.
      expect(await quotaPlan(app, await getRun(app, r.id), stopped(iso(240)), at)).toEqual({ wait: { since: iso(0), tries: 1, until: iso(241) } });
      // A backend the last one tried failed on something else: the spent quota is still why, and when.
      const mixed = new CodingStopped("没有可用的后端可换（其余可用的模型也试过了），已停止：排队超时", agentRunError("排队超时", "queue", true), iso(240));
      expect(stopCause(mixed)).toBe("quota");
      // A reset time already here is not tried at once.
      expect(await quotaPlan(app, await getRun(app, r.id), stopped(iso(0)), at)).toMatchObject({ wait: { until: iso(5) } });
      // Nothing said when: the host's own record of the spent account, else an hour.
      const bare = new Error(RAW, { cause: agentRunError(RAW, "quota") });
      expect(await quotaPlan(app, await getRun(app, r.id), bare, at)).toMatchObject({ wait: { until: iso(61) } });
      await markOutOfQuota(app, agentProfileSchema.parse({ id: "codex", transport: "acp", command: "codex" }), "usage limit", new Date(at), new Date(iso(420)), false);
      expect(await quotaPlan(app, await getRun(app, r.id), bare, at)).toMatchObject({ wait: { until: iso(421) } });
      // Each wait that ends on a spent quota again counts; the coder getting to work clears it (code.ts).
      await setRunOutput(app, r.id, { quotaWait: { since: iso(0), tries: QUOTA_WAITS - 1, until: iso(241) } });
      expect(await quotaPlan(app, await getRun(app, r.id), stopped(iso(600)), at)).toMatchObject({ wait: { since: iso(0), tries: QUOTA_WAITS } });
      await setRunOutput(app, r.id, { quotaWait: { since: iso(0), tries: QUOTA_WAITS, until: iso(601) } });
      expect(await quotaPlan(app, await getRun(app, r.id), stopped(iso(1200)), at)).toEqual({ gaveUp: QUOTA_WAITS });
    });

    it("tells a waiting round with the day's list, says so without a ping when it goes on, and pushes only when it gave up", async () => {
      app.config.agents.autoAdvance.codeOnQuota = "wait";
      await run(app.db, "delete from notifications");
      await run(app.db, "delete from kv where key like 'code-stop:%'");
      const refund = await work("退款支持部分退款", 3), invoice = await work("发票导出加筛选");
      const until = new Date(Date.now() + 4 * 3600_000).toISOString();
      const wait = { wait: { since: new Date().toISOString(), tries: 1, until } };
      await notifyCodeStop(app, await getRun(app, refund.id), stopped(until), OWNER, wait);
      const [first] = await notes();
      expect(first.title).toBe("AI 额度用完，等恢复后接着做：退款支持部分退款");
      expect(first.body).toContain("额度恢复后自己接着上次的进度做，不用管");
      expect(first.body).toContain("第 3 轮停在编码中途");
      // Nothing for the owner to do now: not a card that waits on them, and not a ping of its own.
      expect(first).toMatchObject({ urgency: "later", tone: null, held: 1 });

      await notifyCodeStop(app, await getRun(app, invoice.id), stopped(until), OWNER, wait);
      const second = (await notes())[1];
      expect(second).toMatchObject({ title: "AI 额度用完，2 个交办等恢复后接着做", replaces: first.id, held: 1 });

      // One of them is coding again: the same notification, brought up to date.
      await noteCodeResumed(app, await getRun(app, refund.id), OWNER);
      const third = (await notes())[2];
      expect(third).toMatchObject({ title: "AI 额度用完，2 个交办等恢复后接着做", replaces: second.id, urgency: "silent" });
      expect(third.body).toMatch(/退款支持部分退款\]\(.*\)（第 3 轮，已接着做）/);
      await noteCodeResumed(app, await getRun(app, refund.id), OWNER);
      expect(await notes()).toHaveLength(3);
      await noteCodeResumed(app, await getRun(app, invoice.id), OWNER);
      expect((await notes())[3]).toMatchObject({ title: "2 个交办都接着做了", replaces: third.id, urgency: "silent" });

      // The quota never came back: now it is the owner's, and says how often it tried.
      await notifyCodeStop(app, await getRun(app, invoice.id), stopped(until), OWNER, { gaveUp: QUOTA_WAITS });
      const last = (await notes()).at(-1)!;
      expect(last).toMatchObject({ title: "AI 额度用完，交办停下：发票导出加筛选", urgency: "normal", tone: "warning", replaces: null });
      expect(last.body).toContain(`已经连着等了 ${QUOTA_WAITS} 次额度恢复都没接上`);
    });

    it("leaves a trace on the web when a weaker model took the round over", async () => {
      app.config.agents.autoAdvance.codeOnQuota = "switch";
      await run(app.db, "delete from notifications");
      const r = await work("搜索页加排序", 2);
      await noteCodeSwitched(app, await getRun(app, r.id), OWNER, "spare · m2");
      const [n] = await notes();
      expect(n).toMatchObject({ title: "AI 额度用完，已换成 spare · m2 接着做：搜索页加排序", urgency: "silent", tone: null });
      expect(n.body).toContain("按设置换成 spare · m2 接着第 2 轮做");
      expect(n.body).toContain("没有别的不低于原档位的后端可换");
    });
  });
});
