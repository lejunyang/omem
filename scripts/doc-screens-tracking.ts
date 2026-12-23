/**
 * Demo data for the 团队跟踪 page (web/src/modules/tracking), made up: a team space 项目 A that follows a
 * fictional requirement system through the example plugin the tests use (test/fixtures/plugins/demoflow).
 * Twelve tickets on two processes: one in two stages at once, one that can no longer be read, two whose
 * owner is no member yet, one with a development and a release ticket, one with a blocker the system records. Reminders
 * come from the plugin (two past their planned day) and from two standards the team wrote.
 * A second small plugin gives this space its 级别 list and reads the level off a ticket field; two tickets
 * have none and stay 没定下来.
 * scripts/doc-screens.ts calls it before the server starts.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../src/core/app.ts";
import { one, run } from "../src/core/db.ts";
import { createSpace } from "../src/core/spaces.ts";
import { addMember, createApiToken, createUser, linkIdentity } from "../src/core/users.ts";
import { syncTeamTarget } from "../src/context/items/providers.ts";
import { saveTracking } from "../src/context/items/tracking/settings.ts";
import { signalRound } from "../src/context/items/tracking/signals/round.ts";
import { saveSource } from "../src/context/items/tracking/sources.ts";
import { setChatSettings } from "../src/kernel/agent/session/threads.ts";
import { registerChannel } from "../src/kernel/channels/registry.ts";
import { loadPlugins, trustPlugin } from "../src/kernel/modules/plugins/registry.ts";
import { attachObject, pollObjects } from "../src/loops/flows/plugins/objects.ts";
import { breakTickets, buildUrl, installDemo, releaseUrl, setBuild, setRelease, setStory, signIn, STORIES, type Ticket } from "../test/fixtures/demo-delivery.ts";

const SPACE = "project-a";
const date = (days: number) => new Date(Date.now() + days * 86_400_000).toLocaleDateString("sv");
const at = (id: string, days: number, due?: number) => ({ id, since: date(-days), ...(due === undefined ? {} : { due: date(due) }) });

/** The team's own plugin: its 级别 list, only in this space (`space` in the manifest). */
async function installTiers(app: App) {
  const root = join(app.home, "tier-plugins"), dir = join(root, "shoptiers");
  const level = { flow: "delivery", split: "none", create: ["demoflow:build"], confirm: "requester", follow: "light" };
  const tiers = [
    { ...level, id: "tweak", label: "小改动", hint: "一个人、一处，改文案、换图、调顺序，一两天做完" },
    { ...level, id: "normal", label: "常规需求", hint: "一次上线，要设计或提测，两三个角色接力", split: "stages", follow: "normal" },
    { ...level, id: "project", label: "大需求", hint: "网页和客户端都要改，或者分几次上线", split: "line", confirm: "both", follow: "full" },
  ];
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), `id: shoptiers\nname: 商城团队的级别\nspace: { id: ${SPACE}, name: 项目 A, kind: project }\n`);
  writeFileSync(join(dir, "server.mjs"), `const byScale = { 小: "tweak", 中: "normal", 大: "project" };
export default (api) => api.requestTiers({ id: "shop", label: "商城团队", tiers: ${JSON.stringify(tiers)}, classify: async (_ctx, request) => byScale[request.ticket?.fields.find((f) => f.label === "规模")?.value] ?? null });
`);
  await loadPlugins(app, [{ dir: root, source: "data" }]);
  await trustPlugin(app, "shoptiers", "inprocess");
}

export async function seedTracking(app: App) {
  await installDemo(app);
  createSpace(app, { id: SPACE, name: "项目 A", kind: "project", description: "商城的需求从提出到上线" });
  await installTiers(app);
  const people = [["lead", "小周", "manager"], ["lin", "小林", "editor"], ["wang", "小王", "editor"], ["chen", "小陈", "editor"]] as const;
  for (const [id, name, role] of people) {
    createUser(app, { id: `team-${id}`, name, email: `${id}@example.com` });
    addMember(app, SPACE, `team-${id}`, role);
  }
  signIn(app, "team-lead", ["owner"]);
  const who = (id: string, name: string) => ({ id, name, email: `${id}@example.com` });
  const lin = who("lin", "小林"), wang = who("wang", "小王"), chen = who("chen", "小陈");
  const scale = ["大", "中", "中", "小", "", "小", "小", "中", "大", "中", "", "中"];
  const story = (n: number, title: string, t: Partial<Ticket>) => setStory(app, `S-10${String(n).padStart(2, "0")}`, { title, fields: scale[n - 1] ? [{ label: "规模", value: scale[n - 1] }] : [], ...t });
  story(1, "订单列表支持批量导出", {
    assignee: lin, stages: [at("fe", 3, 2), at("be", 5, 1)], dueAt: date(6), releaseAt: date(8),
    links: [{ kind: "build", key: "D-501", title: "导出接口和前端", url: buildUrl("D-501") }, { kind: "release", key: "R-88", title: "一月第一版", url: releaseUrl("R-88") }],
  });
  story(2, "退款详情页改版", { assignee: wang, stages: [at("ui", 2)], dueAt: date(14) });
  story(3, "发票抬头可以保存多个", { assignee: chen, stages: [at("fe", 1), at("qa", 1)], dueAt: date(4), releaseAt: date(8) });
  story(4, "优惠券叠加规则调整", { assignee: wang, stages: [at("be", 9, -2)], dueAt: date(1), blockers: [{ reason: "叠加上限还没定", waitingOn: "运营", since: date(-6) }] });
  story(5, "售后进度推送", { assignee: { id: "zhao", name: "小赵" }, stages: [at("ui", 8, -1)] });
  story(6, "搜索结果按销量排序", { assignee: lin, stages: [at("qa", 2)], releaseAt: date(8) });
  story(7, "地址簿去重", { assignee: { id: "sun", name: "小孙" }, stages: [at("be", 0)], dueAt: date(20) });
  story(8, "商品评价加图片", { assignee: chen, stages: [at("qa", 4)] });
  story(9, "客户端首页改版", { process: "client", assignee: wang, stages: [at("dev", 12)], dueAt: date(10) });
  story(10, "客户端扫码登录", { process: "client", assignee: chen, stages: [at("gray", 1)], releaseAt: date(3) });
  story(11, "客户端离线浏览", { process: "client", stages: [at("plan", 4)] });
  story(12, "客户端深色模式", { process: "client", assignee: lin, stages: [at("dev", 3)], dueAt: date(12) });
  setBuild(app, "D-501", { title: "导出接口和前端" });
  setRelease(app, "R-88", { title: "一月第一版", stages: [{ id: "approve" }] });

  const { id } = saveSource(app, SPACE, "owner", { provider: STORIES, target: "shop", readBy: "team-lead", enabled: true });
  await syncTeamTarget(app, id);
  await pollObjects(app);
  // Released since: the item closed with it and stays on the board for a week.
  story(8, "商品评价加图片", { status: "online", stages: [] });
  await syncTeamTarget(app, id);
  await pollObjects(app, new Date(Date.now() + 16 * 60_000));
  const itemOf = (key: string) => one<{ item_id: string }>(app.db, "select item_id from external_item_links where external_key=?", key)!.item_id;
  for (const url of [buildUrl("D-501"), releaseUrl("R-88")]) await attachObject(app, itemOf("S-1001"), url, "owner");
  // Two failed reads in a row: this one says 读不到 and keeps what was read last.
  breakTickets(app, ["S-1006"]);
  for (const minutes of [40, 80]) await pollObjects(app, new Date(Date.now() + minutes * 60_000));
  breakTickets(app, []);
  run(app.db, "update flow_objects set read_at=? where key like 'S-10%'", new Date(Date.now() - 4 * 60_000).toISOString());
  run(app.db, "update flow_objects set read_at=? where key='S-1006'", new Date(Date.now() - 26 * 3_600_000).toISOString());

  // No level field on these two; the decision model would have looked and not been sure.
  run(app.db, "update items set tier_by='model' where space_id=? and tier is null", SPACE);

  saveTracking(app, SPACE, "team-lead", { columns: [{ name: "设计中", stages: ["ui", "plan"] }, { name: "开发中", stages: ["fe", "be", "dev"] }, { name: "测试", stages: ["qa"] }, { name: "上线了", stages: ["online"] }] });
  saveTracking(app, SPACE, "team-lead", { standards: { off: [], own: [
    { id: "stuck", name: "停太久", tone: "warn", who: "stage", when: { all: [{ field: "column", op: "in", value: ["设计中", "开发中"] }, { field: "stayedDays", op: "gte", value: "5" }] }, ask: null },
    { id: "soon", name: "快到期还没提测", tone: "danger", who: "owner", when: { all: [{ field: "dueIn", op: "lte", value: "4" }, { not: { field: "column", op: "in", value: ["测试", "上线了"] } }] }, ask: null },
  ] } });
  await signalRound(app);
  saveTracking(app, SPACE, "owner", { report: { chatId: "oc_demo_plan" } });
  // The bot's groups as Feishu would list them; 小周 is in one of them, another belongs to the space.
  linkIdentity(app, "team-lead", "lark", "ou_demo_team_lead");
  run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values('oc_demo_plan','team-lead',?)", new Date().toISOString());
  setChatSettings(app, "lark", "oc_demo_need", { spaceId: SPACE });
  registerChannel(app, { id: "lark", provider: "lark", label: "飞书", maxLength: 4000, caps: {}, notice: false, send: async () => null, direct: () => null,
    groups: async () => [{ id: "oc_demo_plan", name: "项目 A 排期群" }, { id: "oc_demo_need", name: "项目 A 需求群" }, { id: "oc_demo_other", name: "退款改造讨论群" }] });
  return { space: SPACE, manager: createApiToken(app, "team-lead", "演示"), member: createApiToken(app, "team-lin", "演示") };
}
