// vitest run --config web/src/modules/rules/tests/vitest.config.mjs
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRenderer, h, nextTick } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { followMe, setSettingsSections } from "../../../lib/caps";
import { state, toast } from "../../../store";
import App from "../../../App.vue";
import Settings from "../../settings/views/Settings.vue";
import Sources from "../../sources/views/Sources.vue";
import MeetingCheck from "../../sources/components/MeetingCheck.vue";
import Rules from "../views/Rules.vue";
import { blankRule, canEditSpaceRule } from "../lib/space-rule";
import DigestJobs from "../../sources/components/DigestJobs.vue";
import { canDigestSpace } from "../../sources/lib/digest-access";
import Schedules from "../../settings/views/Schedules.vue";
import ScheduleExtras from "../../settings/components/ScheduleExtras.vue";

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn(), del: vi.fn(), onServerEvent: () => () => {}, setLiveEvents: vi.fn() }));
vi.mock("../../../api.ts", () => api);
vi.mock("../../../store.ts", async () => ({
  state: (await import("vue")).reactive({ toasts: [] }), currentSpace: () => state.spaces.find(s => s.id === state.space),
  loadSpaces: vi.fn(), refreshUnread: vi.fn(), kindLabel: {}, toast: vi.fn(), fmtTime: String, relTime: String,
}));
vi.mock("../../../lib/dialog.ts", () => ({ confirmDialog: async () => true }));
const empty = vi.hoisted(() => () => ({ default: { render: () => null } }));
vi.mock("../../../ui/Icon.vue", empty);
vi.mock("../../../ui/CommandPalette.vue", empty);
vi.mock("../../../ui/DialogHost.vue", empty);
vi.mock("../../../ui/ImagePreview.vue", empty);
vi.mock("../../../ui/citations/CitationDrawer.vue", empty);
vi.mock("../../intake/components/CaptureDialog.vue", empty);
vi.mock("../../asks/components/ApprovalSettings.vue", empty);
vi.mock("../../settings/components/OperationRulesSettings.vue", empty);
vi.mock("../../settings/components/AuditTrail.vue", empty);
vi.mock("../../../ui/Markdown.vue", empty);
vi.mock("../../../ui/RichText.vue", empty);
vi.mock("../../sources/components/SourceTree.vue", empty);
vi.mock("../../sources/components/ChatView.vue", empty);
vi.mock("../../sources/components/SourceStructured.vue", empty);
vi.mock("../../sources/components/CodeView.vue", empty);
vi.mock("../../../preload.ts", () => ({ view: () => ({}), preloadWhenIdle() {}, preloadRoute() {} }));
vi.mock("../../settings/lib/ctx.ts", async () => {
  const config = (await import("vue")).ref({ heartbeat: { gate: "off", sweepHours: 4 } });
  return { provideSettings: () => ({ config, loadSections: async () => {}, load: async () => {} }), settingsContext: () => null, useSettings: () => ({ config, saveConfig: vi.fn() }) };
});

// Use Vue's client renderer and memory history so lifecycle hooks, v-model, scope switches
// and button events run just as on the page. The only host nodes are in-memory objects.
class Element {
  constructor(tag, text = "") { Object.assign(this, { tag, text, props: {}, children: [], events: {} }); }
  get content() { return this.text + this.children.map(c => c.content).join(""); }
  get nodes() { return [this, ...this.children.flatMap(c => c.nodes)]; }
  get nextSibling() { return this.parent?.children[this.parent.children.indexOf(this) + 1]; }
  querySelectorAll() { return []; }
  addEventListener(type, handler) { this.events[type] = handler; }
  focus() {}
  getRootNode() { return root; }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); }
}
let root, app, router;
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await nextTick(); };
async function mount(component, path, props = {}, shell = false) {
  root = new Element("root");
  const renderer = createRenderer({
    createElement: tag => new Element(tag), createText: t => new Element("text", t), createComment: () => new Element("comment"),
    setText: (n, t) => { n.text = t; }, setElementText: (n, t) => { n.children = []; n.text = t; },
    insertStaticContent(text, parent) { const node = new Element("static", text); node.parent = parent; parent.children.push(node); return [node, node]; },
    insert(n, parent, before) {
      n.remove();
      n.parent = parent;
      parent.children.splice(before ? parent.children.indexOf(before) : parent.children.length, 0, n);
    },
    remove: n => n.remove(), parentNode: n => n.parent, nextSibling: n => n.nextSibling,
    patchProp(n, key, _, val) { n.props[key] = val; }, querySelector: () => root,
  });
  router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/:path(.*)", component, props }] });
  await router.push(path);
  app = renderer.createApp(shell ? App : { render: () => h(RouterView) });
  app.use(router);
  app.mount(root);
  await flush();
}
const named = label => root.nodes.find(n => n.props["aria-label"] === label);
const button = name => root.nodes.find(n => n.tag === "button" && n.content.trim() === name);
async function click(n) {
  expect(n, "control should exist").toBeDefined();
  expect(n.props.disabled).toBeFalsy();
  n.props.onClick({ preventDefault() {}, stopPropagation() {} });
  await flush();
}
async function type(n, value) {
  n.value = value;
  n.events.input({ target: n });
  await flush();
}
beforeEach(() => {
  vi.stubGlobal("document", { activeElement: null, querySelector() {}, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("location", { hash: "" });
  vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("window", { setTimeout, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("HTMLElement", Element);
  // v-model asks which root an input is in before it writes a new value into it.
  vi.stubGlobal("Document", class {});
  vi.stubGlobal("ShadowRoot", class {});
  state.space = "project A";
  state.spaces = [{ id: state.space, name: "项目 A" }];
  state.me = { id: "m", role: "member", perms: [], caps: [], spaceCaps: {}, spaces: [state.space] };
  followMe(() => state.me);
  setSettingsSections(null);
  api.get.mockResolvedValue([]);
});
afterEach(() => { app?.unmount(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

it("offers a one-off meeting check only for an authorized attendee and clears the action on revocation", async () => {
  state.me.caps = ["ask.send", "listen.own"];
  api.get.mockResolvedValueOnce({ available: true });
  await mount(MeetingCheck, "/sources/meeting-a", { sourceId: "meeting-a" });
  expect(api.get).toHaveBeenCalledWith("/api/listen/meeting-check/meeting-a");
  api.post.mockResolvedValueOnce({ runId: "check-a" });
  await click(button("查证会议问题"));
  expect(api.post).toHaveBeenCalledWith("/api/listen/meeting-check/meeting-a");
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("只记在这次运行"), "ok", "#/runs/check-a");
  state.me.caps = ["ask.send"];
  await flush();
  expect(button("查证会议问题")).toBeUndefined();
});

it("opens and cancels an event wake without a rule lookup or administrative requests", async () => {
  const wake = { id: "rule/1", kind: "event", note: "留意进度", detail: "有新消息", setBy: { agent: "助手" }, target: {} };
  api.get.mockResolvedValueOnce([wake]);
  await mount(Rules, "/rules?wake=rule%2F1");
  expect(api.get.mock.calls).toEqual([["/api/wakes"]]);
  expect(root.content).toContain(wake.note);
  await click(button("取消唤醒"));
  expect(api.del).toHaveBeenCalledWith("/api/wakes/rule%2F1");
  expect(root.content).not.toContain(wake.note);
  expect(root.content).not.toContain("我的规则");
});

const ownOptions = {
  fields: { message: { "chat.id": "会话 id", "message.text": "消息内容" }, doc: { "doc.title": "文档标题" }, object: {}, omem: { "omem.kind": "类型（运行类型）", "omem.title": "标题" } },
  omemTypes: [{ type: "run.done", label: "运行结束" }, { type: "run.failed", label: "运行失败" }], objectKinds: [], chats: [{ id: "oc_a", name: "项目 A 群" }],
  spaces: [{ id: "personal-m", name: "我的个人空间" }], contexts: [],
};
const ownRow = (over = {}) => ({
  id: "p", name: "进度", description: "有人说进度就告诉我", enabled: true, trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] },
  conditions: { field: "message.text", op: "contains", value: "进度" }, judge: "code", judgeWith: "decision", actions: [{ type: "notify", urgent: false }],
  hits: 1, lastFiredAt: "昨天", stopped: null, firings: [{ id: 1, at: "昨天", summary: "进度怎么样了", judgedBy: "code", reason: "", results: [{ action: "notify", ok: true, detail: "已通知" }] }], ...over,
});
const own = (over = {}, ...rules) => ({ edit: true, ai: false, max: 32, options: ownOptions, rules, ...over });

it("edits a person's own rules in the shared editor and offers nothing they cannot use", async () => {
  state.me.caps = ["rules.view", "rules.edit", "rules.own"];
  api.get.mockResolvedValue(own({}, ownRow()));
  await mount(Rules, "/rules?scope=personal&id=p");
  expect(root.content).toContain("进度怎么样了");
  expect(root.content).toContain("用最近的消息试一试");
  // 没给“自己的规则里用 AI”：要用 AI 的、别的身份做的都不出现。
  expect(root.content).not.toMatch(/按说明生成|模型判断|交给助手|第一次看到的群|会议|转发|脚本|通知主人/);
  expect(named("判断方式")).toBeUndefined();
  await type(named("规则名"), "状态");
  await click(button("保存"));
  const { id, hits, lastFiredAt, stopped, firings, ...definition } = ownRow({ name: "状态" });
  expect(api.put).toHaveBeenCalledWith("/api/rules/personal/p", definition);
  await click(named("启用 进度").parent);
  expect(api.put.mock.calls.at(-1)[1].enabled).toBe(false);
  await click(button("试一试"));
  expect(api.post).toHaveBeenCalledWith("/api/rules/personal/test", expect.objectContaining({ rule: expect.objectContaining({ actions: [{ type: "notify", urgent: false }] }) }));
  await click(button("删除"));
  expect(api.del).toHaveBeenCalledWith("/api/rules/personal/p");
  await click(button("新建"));
  await type(named("规则名"), "提醒");
  const value = root.nodes.find(n => n.props.placeholder === "值");
  await type(value, "状态");
  value.props.onChange({ target: value });
  await click(button("保存"));
  expect(api.post).toHaveBeenLastCalledWith("/api/rules/personal", expect.objectContaining({ name: "提醒", enabled: true, actions: [{ type: "notify", urgent: false }] }));
  expect(api.get.mock.calls.every(([url]) => url === "/api/rules/personal")).toBe(true);
});

it("uses the follow-up's own endpoint without resubmitting its action or changing its account", async () => {
  state.me.ownRules = true;
  const follow = ownRow({ id: "situation:ctx", name: "交接", canEdit: true, origin: { kind: "situation", contextId: "ctx", name: "交接" },
    follow: { note: "核对未完事项", spaceId: state.space, status: "active" }, actions: [{ type: "context", context: "ctx" }] });
  api.get.mockResolvedValue(own({ edit: false }, follow));
  await mount(Rules, "/rules?scope=personal&id=situation%3Actx");
  expect(root.content).toContain("核对未完事项");
  expect(root.content).not.toContain("用最近的消息试一试");
  await type(named("规则名"), "交接计划");
  api.put.mockResolvedValueOnce({ pendingApproval: true });
  await click(button("保存"));
  expect(api.put).toHaveBeenCalledWith("/api/rules/situation%3Actx", { name: "交接计划", enabled: true });
  expect(toast).toHaveBeenCalledWith("已提交，等待本机账号持有人确认", "ok");
  await click(named("启用 交接").parent);
  expect(api.put.mock.calls.at(-1)[1]).toEqual({ name: "交接", enabled: false });
  await click(button("删除"));
  expect(api.del).toHaveBeenCalledWith("/api/rules/situation%3Actx");
});

it("keeps a revoked follow-up read-only even when the member retains ordinary personal rules", async () => {
  state.me.caps = ["rules.own"];
  api.get.mockResolvedValue(own({}, ownRow({ canEdit: false, stopped: "权限已变化", origin: { kind: "situation", contextId: "c" } })));
  await mount(Rules, "/rules?scope=personal&id=p");
  expect(root.content).toContain("只能查看规则摘要");
  expect(named("启用 进度")).toBeUndefined();
  expect(button("保存")).toBeUndefined();
  expect(button("删除")).toBeUndefined();
});

it("writes an own rule from one sentence when they may use AI", async () => {
  state.me.caps = ["rules.own", "rules.own.ai"];
  api.get.mockResolvedValue(own({ ai: true }));
  await mount(Rules, "/rules?scope=personal&new=1");
  await type(root.nodes.find(n => n.tag === "textarea"), "有人问进度就让助手查一下");
  api.post.mockResolvedValueOnce({ rule: { ...ownRow({ name: "查进度" }), actions: [{ type: "agent", spec: "assistant", task: "查进度", reply: "none", ownTopic: false }] } });
  await click(button("按说明生成"));
  expect(api.post).toHaveBeenCalledWith("/api/rules/personal/draft", { description: "有人问进度就让助手查一下" });
  expect(named("规则名").value).toBe("查进度");
  expect(root.content).toContain("由机器人在群里回");
  expect(api.put).not.toHaveBeenCalled();
});

it("keeps rules listed with the reason after the permission is taken back, to read and delete only", async () => {
  state.me.caps = [];
  state.me.ownRules = true;
  api.get.mockResolvedValue(own({ edit: false }, ownRow({ stopped: "你管自己规则的权限被收回了" })));
  await mount(Rules, "/rules?scope=personal&id=p");
  expect(root.content).toContain("你管自己规则的权限被收回了");
  for (const name of ["新建", "保存", "试一试"]) expect(button(name)).toBeUndefined();
  expect(named("启用 进度")).toBeUndefined();
  await click(button("删除"));
  expect(api.del).toHaveBeenCalledWith("/api/rules/personal/p");
});

it("does not grant personal or shared access from legacy membership and respects a disabled module", async () => {
  delete state.me.caps;
  delete state.me.spaceCaps;
  await mount(Rules, "/rules");
  expect(api.get.mock.calls).toEqual([["/api/wakes"]]);
  state.me.modulesOff = ["rules"];
  await flush();
  expect(root.content).toBe("");
  expect(canDigestSpace(state.space)).toBe(false);
});

function sharedRule() {
  return { ...blankRule(state.space), id: "r", name: "通知", canEdit: true, conditions: { field: "message.text", op: "contains", value: "进度" } };
}
it("uses the selected space, skips private mappings and rechecks canEdit on detail", async () => {
  state.me.spaceCaps = { "rules.space.view": [state.space], "rules.space.edit": [state.space] };
  const rule = sharedRule();
  const summary = { id: "s", name: "只看", spaceId: state.space, event: "message", actions: [{ type: "notify" }], canEdit: false };
  const url = "/api/rules?space=project%20A";
  api.get.mockImplementation(async path => path === "/api/wakes" ? [] : path === url ? [summary, rule, { ...rule, spaceId: "elsewhere", name: "隐藏" }] : { ...summary, id: "r" });
  await mount(Rules, "/rules?id=s");
  expect(root.content).toContain("只读");
  expect(root.content).not.toContain("隐藏");
  expect(named("规则名")).toBeUndefined();
  await router.replace("/rules?id=r");
  await flush();
  expect(named("规则名")).toBeUndefined();
  expect(api.get.mock.calls).toEqual([[url], ["/api/rules/r"]]);
  state.space = "other";
  await flush();
  expect(root.content).not.toContain("只看");
  expect(api.get).toHaveBeenLastCalledWith("/api/wakes");
});

it("creates, edits and deletes a scoped rule without exposing the global editor", async () => {
  state.me.spaceCaps = { "rules.space.edit": "*" };
  const r = sharedRule();
  api.get.mockImplementation(async path => path.includes("?") ? [r] : { ...r, firings: [{ summary: "不应显示" }] });
  await mount(Rules, "/rules?id=r");
  expect(root.content).not.toMatch(/预查|不应显示|JSON|转发|脚本|试一试|借用/);
  await type(named("规则名"), "处理");
  await click(button("保存"));
  expect(api.put).toHaveBeenCalledWith("/api/rules/r", expect.objectContaining({ name: "处理", spaceId: state.space, actions: r.actions }));
  expect(api.put.mock.calls[0][1]).not.toHaveProperty("firings");
  await click(button("删除"));
  expect(api.del).toHaveBeenCalledWith("/api/rules/r");
  await click(button("新建"));
  await type(named("规则名"), "检查");
  const value = root.nodes.find(n => n.props.placeholder === "值");
  await type(value, "状态");
  value.props.onChange({ target: value });
  await click(button("保存"));
  expect(api.post).toHaveBeenCalledWith("/api/rules", expect.objectContaining({ spaceId: state.space, name: "检查" }));
  expect(api.get.mock.calls.every(([url]) => url === "/api/rules/r" || url === "/api/rules?space=project%20A")).toBe(true);
});

it("fails closed for unsupported actions, missing flags and nested space selectors", () => {
  const rule = sharedRule();
  for (const extra of [{ canEdit: undefined }, { conversationId: "other" }, { spaceId: "other" },
    { conditions: { any: [{ not: { field: "omem.space", op: "equals", value: "other" } }] } },
    ...["script", "forward", "probe", "wait-message"].map(type => ({ actions: [{ type }] })),
    ...[{ space: "other" }, { runAs: ["m"] }, { probes: ["test"] }].map(a => ({
      actions: [{ type: "agent", spec: "assistant", reply: "none", ...a }],
    }))]) expect(canEditSpaceRule({ ...rule, ...extra }, state.space)).toBe(false);
});

it("drops an old personal response when the account changes", async () => {
  state.me.caps = ["rules.own"];
  const deferred = Promise.withResolvers();
  api.get.mockReturnValueOnce(deferred.promise).mockResolvedValue(own());
  await mount(Rules, "/rules?scope=personal");
  state.me = { ...state.me, id: "next" };
  await flush();
  deferred.resolve(own({}, ownRow({ id: "old", name: "前一个人" })));
  await flush();
  expect(root.content).not.toContain("前一个人");
  expect(api.get).toHaveBeenCalledTimes(2);
});

async function digest(options, jobs = []) {
  state.me.spaceCaps = { "sources.digest": [state.space] };
  api.get.mockImplementation(async path => path === "/api/digest-jobs?all=1" ? jobs : options);
  await mount(DigestJobs, "/sources", { space: state.space });
  expect(api.get.mock.calls).toEqual([["/api/digest-jobs/options?space=project%20A"], ["/api/digest-jobs?all=1"]]);
}
it("previews and starts only an allowed mode in the current space", async () => {
  await digest({ canDigest: true, canTriage: false });
  expect(canDigestSpace("other")).toBe(false);
  expect(button("分级")).toBeUndefined();
  expect(button("精读整理")).toBeDefined();
  const goal = root.nodes.find(n => n.tag === "textarea");
  await type(goal, " 核对进度 ");
  api.post.mockResolvedValueOnce({ matched: 7 });
  await click(button("看看圈中多少份"));
  expect(api.post).toHaveBeenCalledWith("/api/digest-jobs/preview", { space: state.space, mode: "digest", filter: {}, goal: "核对进度" });
  expect(root.content).toContain("7 份");
  await type(goal, "汇总");
  expect(root.content).not.toContain("7 份");
  await click(button("开始"));
  expect(api.post).toHaveBeenLastCalledWith("/api/digest-jobs", expect.objectContaining({ space: state.space, mode: "digest", goal: "汇总" }));
});
it("does not show preview or creation when no modes are available and still controls owned jobs", async () => {
  const item = { id: "job/1", spaceId: state.space, mode: "triage", status: "active", label: "进行中", body: {} };
  await digest({ canDigest: false, canTriage: false }, [item, { ...item, spaceId: "other", label: "不可见" }]);
  expect(root.content).toContain("没有可用的整理方式");
  expect(root.content).not.toMatch(/不可见|看看圈中|开始/);
  await click(button("暂停"));
  expect(api.post).toHaveBeenCalledWith("/api/digest-jobs/job%2F1/pause");
  named("同时跑几批").props.onChange({ target: { value: "5" } });
  await flush();
  expect(api.put).toHaveBeenCalledWith("/api/digest-jobs/job%2F1", { parallel: 5 });
});
it("discards delayed preview results after a mode change", async () => {
  await digest({ canDigest: true, canTriage: true });
  const pending = Promise.withResolvers();
  api.post.mockReturnValueOnce(pending.promise);
  await click(button("看看圈中多少份"));
  await click(button("精读整理"));
  pending.resolve({ matched: 99 });
  await flush();
  expect(root.content).not.toContain("99 份");
});

const schedule = { id: "t", kind: "heartbeat", cron: "0 9 * * *", enabled: false };
async function schedules(row) {
  api.get.mockImplementation(async path => path === "/api/rules" ? [] : { schedules: [row], next: {}, labels: {} });
  await mount(Schedules, "/settings?tab=schedules");
}
it("does not fetch schedules with only schedules.run, even with legacy agent management", async () => {
  state.me.caps = ["schedules.run"];
  state.me.perms = ["agents.manage"];
  await schedules(schedule);
  expect(api.get).not.toHaveBeenCalled();
  expect(named("展开")).toBeUndefined();
});
it("can run but cannot edit or configure, including nested settings and absent rule config", async () => {
  state.me.caps = ["settings.assistant.view", "schedules.run"];
  await schedules({ ...schedule, canEdit: false, canRun: true, canConfigure: false });
  expect(api.get.mock.calls).toEqual([["/api/schedules"]]);
  expect(root.nodes.find(n => n.props.role === "switch").props["aria-disabled"]).toBe(true);
  await click(named("展开"));
  expect(root.content).toContain("只读");
  expect(named("先判断要不要巡检")).toBeUndefined();
  await click(root.nodes.find(n => n.props.title === "立即运行"));
  expect(api.post).toHaveBeenCalledWith("/api/schedules/t/run");
  expect(api.put).not.toHaveBeenCalled();
  state.me = { ...state.me, id: "other", caps: [] };
  await flush();
  expect(named("展开")).toBeUndefined();
});
it("runs personal maintenance separately from triggering the instance schedule", async () => {
  state.me.caps = ["settings.assistant.view", "schedules.run"];
  await schedules({ ...schedule, id: "work-state", kind: "work-state", canRun: true, personal: "整理我的工作线" });
  await click(named("展开"));
  await click(named("整理我的工作线"));
  expect(api.post).toHaveBeenCalledWith("/api/schedules/work-state/run", { mine: true });
  expect(api.put).not.toHaveBeenCalled();
});
it("lets canEdit change the schedule without run or configuration privileges", async () => {
  state.me.caps = ["settings.assistant.view"];
  await schedules({ ...schedule, kind: "lark-curate", canEdit: true });
  expect(root.nodes.find(n => n.props.title === "立即运行").props.disabled).toBe(true);
  await click(root.nodes.find(n => n.props.role === "switch").parent);
  expect(api.put).toHaveBeenCalledWith("/api/schedules/t", { enabled: true });
  await click(named("展开"));
  expect(named("筛选方向")).toBeUndefined();
  expect(root.content).not.toContain("只读");
});
it("allows task configuration independently", async () => {
  state.me.caps = ["settings.assistant.view"];
  await schedules({ ...schedule, kind: "lark-curate", canConfigure: true, config: { limit: 2 } });
  await click(named("展开"));
  named("筛选方向").props.onChange({ target: { value: "进度" } });
  await flush();
  expect(api.put).toHaveBeenCalledWith("/api/schedules/t", { config: { limit: 2, direction: "进度" } });
});
it.each(["member", "owner"])("handles missing flags and redacted config for %s", async role => {
  state.me.role = role;
  state.me.caps = ["settings.assistant.view", "settings.assistant.edit", "schedules.run"];
  await schedules({ ...schedule, kind: "rule" });
  expect(!!root.nodes.find(n => n.props.title === "立即运行").props.disabled).toBe(role !== "owner");
  await click(named("展开"));
  expect(root.content).not.toContain("打开这条规则");
});
it.each(["asks-backfill", "replay"])("keeps %s secondary controls out of reach with partial grants", async task => {
  state.me.caps = ["settings.assistant.view", "schedules.run"];
  api.get.mockResolvedValue({ schedules: [{ id: task, canRun: true, canEdit: true, canConfigure: false }] });
  await mount({ render: () => h(ScheduleExtras, { task }, () => h("button", "直接修改")) }, "/settings");
  expect(button("直接修改")).toBeUndefined();
  expect(root.content).toContain("定时任务");
});

it("offers the rules link to a signed-in member without opening the archive or probe routes", async () => {
  await mount(Rules, "/rules", {}, true);
  expect(root.nodes.find(n => n.props.href === "/rules")).toBeDefined();
  expect(api.get).toHaveBeenCalledWith("/api/wakes");
  for (const path of ["/rules/archive", "/rules/probes"]) {
    await router.push(path);
    await flush();
    expect(router.currentRoute.value.path).toBe("/ask");
  }
  state.me.modulesOff = ["rules"];
  await flush();
  expect(root.nodes.find(n => n.props.href === "/rules")).toBeUndefined();
});

it("exposes the schedules tab via the settings deep link even without configuration keys", async () => {
  state.me.caps = ["settings.assistant.view"];
  api.get.mockImplementation(async path => path === "/api/schedules" ? { schedules: [schedule] } : []);
  await mount(Settings, "/settings?tab=schedules", {}, true);
  expect(button("定时任务")).toBeDefined();
  await vi.waitFor(() => expect(named("展开")).toBeDefined());
  expect(api.get).toHaveBeenCalledWith("/api/schedules");
});

it("opens the digest dialog from materials only in the granted space and closes it on an account change", async () => {
  state.me.spaceCaps = { "sources.view": "*", "sources.digest": ["other"] };
  api.get.mockImplementation(async url => url.includes("/options?") ? { canTriage: true, canDigest: false } : []);
  await mount(Sources, "/sources", {}, true);
  expect(named("整理")).toBeUndefined();
  state.me.spaceCaps["sources.digest"] = [state.space];
  await flush();
  await click(named("整理"));
  expect(button("分级")).toBeDefined();
  expect(button("精读整理")).toBeUndefined();
  state.me = { ...state.me, id: "next" };
  await flush();
  expect(button("分级")).toBeUndefined();
});

it("keeps summary rows read-only while the owner can still open a complete legacy rule", async () => {
  state.me.role = "owner";
  state.me.caps = ["rules.own"];
  state.me.modulesOff = ["mentions", "lark"];
  const summary = { id: "s", canEdit: false, name: "只看", event: "message", actions: [{ type: "notify" }], enabled: true };
  const rule = { ...sharedRule(), canEdit: undefined, firings: [] };
  api.get.mockImplementation(async path => {
    if (path.startsWith("/api/rules?")) return [summary, rule];
    if (path === "/api/rules/s") return summary;
    if (path === "/api/rules/r") return rule;
    if (path === "/api/rule-options") return { fields: {}, ops: [], specs: [], chats: [], groups: [], conversations: [] };
    if (path === "/api/first-look/options") return { probes: [] };
    return [];
  });
  await mount(Rules, "/rules?id=s");
  await vi.waitFor(() => expect(root.content).toContain("只读"), { timeout: 5000 });
  expect(named("规则名")).toBeUndefined();
  expect(named("启用 只看")).toBeUndefined();
  await router.replace("/rules?id=r");
  await flush();
  expect(named("规则名").value).toEqual("通知");
  expect(root.content).toContain("试一试");
  // The owner's rules are the shared ones.
  expect(button("我的规则")).toBeUndefined();
});

it("never grants creation or editing to space readers, even with a crafted new-rule link", async () => {
  state.me.spaceCaps = { "rules.space.view": [state.space] };
  api.get.mockResolvedValue([sharedRule()]);
  await mount(Rules, "/rules?new=1&follow=1");
  expect(button("新建")).toBeUndefined();
  expect(named("规则名")).toBeUndefined();
  await router.replace("/rules?id=r");
  await flush();
  expect(root.content).toContain("只读");
  expect(button("删除")).toBeUndefined();
  expect(api.get.mock.calls).toEqual([["/api/rules?space=project%20A"]]);
});

it("sends cron without configuration from a canEdit-only row", async () => {
  state.me.caps = ["settings.assistant.view"];
  await schedules({ ...schedule, cron: "0 9 1 * *", canEdit: true, canRun: false, canConfigure: false });
  await click(named("展开"));
  const expression = named("cron 表达式");
  expression.props.onInput({ target: { value: "0 10 1 * *" } });
  expression.props.onChange();
  await flush();
  expect(api.put).toHaveBeenCalledWith("/api/schedules/t", { cron: "0 10 1 * *" });
  expect(named("先判断要不要巡检")).toBeUndefined();
});
