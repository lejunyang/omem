import { expect, test } from "vitest";
import type { BridgeState, BridgeTaskState } from "./bridge-messages.ts";
import { absentPresence, bridgePresence } from "./bridge-state.ts";
import {
  attentionCount,
  attentionText,
  bridgeMode,
  operating,
  pendingReason,
  presenceReasons,
  progressSegments,
  recordRow,
  recordTime,
  siteUsage,
  stepCounter,
  stepRows,
  taskForPending,
  taskSource,
  taskTitle,
  type BridgeTaskView
} from "./bridge-view.ts";

const steps = ["打开退款管理", "读出待处理", "勾选 4 条", "点击「批量通过」", "确认"].map((description, i) => ({ id: `s${i + 1}`, description, action: "click" as const }));
const task = (patch: Partial<BridgeTaskView> = {}): BridgeTaskView => ({
  taskId: "t1", runId: "r1", kind: "act", tabId: 7, phase: "running", steps, index: 3,
  results: steps.slice(0, 3).map((s) => ({ id: s.id, ok: true })), ...patch
});
const state = (patch: Partial<BridgeState> = {}): BridgeState => ({
  enabled: true, connected: true, browser: { id: "b", name: "Windows 上的 Chrome" }, presence: absentPresence(), tasks: [], pending: [], recent: [], ...patch
});

test("在场的三条依据：满足和不满足各有说法", () => {
  const present = presenceReasons(bridgePresence({ idle: "active", focused: true, active: true, sidepanelOpen: true }));
  expect(present.every((r) => r.ok)).toBe(true);
  expect(present.map((r) => r.label)).toEqual(["刚才有键鼠操作", "被操作的是前台标签页", "侧边栏开着"]);
  const away = presenceReasons(bridgePresence({ idle: "idle", focused: true, active: false, sidepanelOpen: true }));
  expect(away.filter((r) => !r.ok).map((r) => r.key)).toEqual(["idle", "foreground"]);
});

test("页面状态：名单为空是关着，有事时不看连接，没事时分没连 omem、在连、在重连、空闲", () => {
  expect(bridgeMode(null, true)).toBe("off");
  expect(bridgeMode(state({ enabled: false }), true)).toBe("off");
  expect(bridgeMode(state({ connected: false }), false)).toBe("no-omem");
  expect(bridgeMode(state(), false)).toBe("idle");
  expect(bridgeMode(state({ connected: false }), true)).toBe("connecting");
  expect(bridgeMode(state({ connected: false, error: "fetch failed" }), true)).toBe("reconnecting");
  expect(bridgeMode(state(), true)).toBe("idle");
  expect(bridgeMode(state({ tasks: [task()] }), false)).toBe("busy");
});

test("要本人动手的数和横幅：等批准加上停在登录框的", () => {
  const pending = { method: "POST", host: "shop.example.test", path: "/api/refunds/batch-approve", askId: "a1", runId: "r1", rule: null };
  expect(attentionCount(state())).toBe(0);
  expect(attentionText(state())).toBeNull();
  expect(attentionCount(state({ pending: [pending], tasks: [task({ phase: "login" })] }))).toBe(2);
  expect(attentionText(state({ pending: [pending] }))).toBe("助手等你批准 1 个写请求");
  expect(attentionText(state({ tasks: [task({ phase: "login" })] }))).toBe("助手停在登录框，等你处理");
  // 等你允许名单外的站点：也算要你动手，横幅写出是哪个站点
  const site = task({ phase: "site", site: { host: "partner.example.test", url: "https://partner.example.test/" } });
  expect(attentionCount(state({ pending: [pending], tasks: [site] }))).toBe(2);
  expect(attentionText(state({ tasks: [site] }))).toBe("助手等你允许打开 partner.example.test");
  expect(attentionText(state({ pending: [pending], tasks: [site, task({ taskId: "t2", phase: "login" })] }))).toBe("助手等你批准 1 个写请求，还要允许打开 partner.example.test，还停在一个登录框");
  expect(operating(state({ tasks: [site] }))).toBe(true);
  expect(stepRows(site)[3]).toMatchObject({ state: "waiting", note: "等你允许 partner.example.test" });
  expect(operating(state({ tasks: [task()] }))).toBe(true);
  expect(operating(state())).toBe(false);
  expect(taskForPending(state({ tasks: [task({ phase: "pending" })] }), pending)?.taskId).toBe("t1");
  expect(pendingReason(pending)).toBe("没见过的写接口");
  expect(pendingReason({ ...pending, rule: "批量类接口在场也要问" })).toBe("规则「批量类接口在场也要问」");
});

test("步骤：做完、正在做、等你、失败、还没做；进度条和计数", () => {
  expect(stepRows(task()).map((r) => r.state)).toEqual(["done", "done", "done", "current", "todo"]);
  // 点击已经做完、它引起的写请求在等批准：这一步仍是“在等”
  expect(stepRows(task({ phase: "pending", results: steps.slice(0, 4).map((s) => ({ id: s.id, ok: true })) }))[3].state).toBe("waiting");
  const waiting = stepRows(task({ phase: "pending" }));
  expect(waiting[3]).toMatchObject({ state: "waiting", note: "等你批准" });
  expect(stepRows(task({ phase: "failed", message: "对上多个元素" }))[3]).toMatchObject({ state: "failed", note: "对上多个元素" });
  expect(progressSegments(task({ phase: "login" }))).toEqual(["done", "done", "done", "waiting", "todo"]);
  expect(stepCounter(task())).toEqual({ current: 4, total: 5 });
  expect(stepCounter(task({ kind: "read", steps: [] }))).toBeNull();
  expect(taskTitle(task())).toBe("点击「批量通过」");
  expect(taskSource(task())).toBe("助手临场操作");
});

test("回放：步号从 startStep 起，总数是完整技能的步数；没有 skill 字段时照样能显示", () => {
  const replay = task({ kind: "replay" as BridgeTaskState["kind"], skill: "导出退款明细", startStep: 4, totalSteps: 9, steps: steps.slice(0, 2), index: 1, results: [{ id: "s1", ok: true }] });
  expect(taskSource(replay)).toBe("照技能「导出退款明细」回放");
  expect(stepRows(replay).map((r) => r.number)).toEqual([4, 5]);
  expect(stepCounter(replay)).toEqual({ current: 5, total: 9 });
  expect(taskSource(task({ kind: "replay" as BridgeTaskState["kind"] }))).toBe("照技能回放");
});

test("记录：判定拆出方法和路径，依据有就写；任务写做完或停下", () => {
  const allow = recordRow({ at: 0, kind: "judgment", description: "POST shop.example.test/api/refunds/r-1/remark", outcome: "allow" });
  expect(allow).toMatchObject({ verdict: "放行", tone: "ok", method: "POST", host: "shop.example.test", path: "/api/refunds/r-1/remark" });
  expect(allow.basis).toBeUndefined();
  expect(recordRow({ at: 0, kind: "judgment", description: "DELETE a.test/x", outcome: "deny", reason: "rule", rule: "删结算账户" } as never).basis).toBe("规则「删结算账户」");
  expect(recordRow({ at: 0, kind: "judgment", description: "POST a.test/x", outcome: "allow", reason: "presence" } as never).basis).toBe("你在场");
  expect(recordRow({ at: 0, kind: "task", description: "act", outcome: "完成" })).toMatchObject({ verdict: "做完", path: "临场操作" });
  expect(recordRow({ at: 0, kind: "task", description: "read", outcome: "页面加载超时" })).toMatchObject({ verdict: "停下", basis: "页面加载超时" });
});

test("时间：今天只写时分，别的天带日期", () => {
  const now = new Date(2026, 10, 30, 12).getTime();
  expect(recordTime(new Date(2026, 10, 30, 10, 4).getTime(), now)).toBe("10:04");
  expect(recordTime(new Date(2026, 10, 28, 9, 58).getTime(), now)).toBe("11-28 09:58");
});

test("站点最近用过几次：只数落在这个站点上的写请求判定，带端口的主机也认", () => {
  const recent = [
    { at: 1, kind: "judgment" as const, description: "POST a.example.test/x", outcome: "allow" },
    { at: 2, kind: "judgment" as const, description: "POST example.test/y", outcome: "deny" },
    { at: 3, kind: "judgment" as const, description: "PUT admin.other.test:8080/z", outcome: "allow" },
    { at: 4, kind: "task" as const, description: "act", outcome: "完成" }
  ];
  expect(siteUsage(["*.example.test", "admin.other.test:8080", "never.test"], recent)).toEqual({ "*.example.test": 2, "admin.other.test:8080": 1, "never.test": 0 });
});
