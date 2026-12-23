// 假的需求系统和发布系统（test/fixtures/demo-delivery.ts 改它们的内容）。每次读都要有登录，谁的登录读的记在 reads.json。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const WEB = { id: "web-requirement", label: "网页需求", stages: [
  { id: "ui", label: "视觉设计", group: "设计" }, { id: "fe", label: "前端开发", group: "研发" },
  { id: "be", label: "后端开发", group: "研发" }, { id: "qa", label: "提测", group: "测试" },
] };
const CLIENT = { id: "client-requirement", label: "客户端需求", stages: [
  { id: "plan", label: "排期" }, { id: "dev", label: "双端开发" }, { id: "gray", label: "灰度" },
] };
const RELEASE = { id: "gray-release", label: "灰度发布", stages: [
  { id: "approve", label: "审批" }, { id: "rolling", label: "灰度中" }, { id: "full", label: "全量" },
] };

export default function register(api) {
  const file = (name) => join(api.dataDir, name);
  const load = (name, empty) => (existsSync(file(name)) ? JSON.parse(readFileSync(file(name), "utf8")) : empty);
  const system = () => ({ stories: {}, builds: {}, releases: {}, broken: [], ...load("system.json", {}) });
  async function signedIn(ctx, what) {
    const login = ctx.credential?.("account"), token = login && await login.secret.get();
    if (!token) throw new Error("没有登录示例系统");
    writeFileSync(file("reads.json"), JSON.stringify([...load("reads.json", []), { by: login.userId, for: ctx.userId, space: ctx.spaceId, what }]));
  }
  const state = (kind, key) => {
    const s = system(), x = s[kind][key];
    if (!x || s.broken?.includes(key)) throw new Error(`${key} 读不出来`);
    const { fields, stages, people, dueAt, releaseAt, blockers, chats, links } = x;
    return { title: x.title, status: x.status, fields, link: `https://demo.example.test/${kind}/${key}`, facts: { stages, people, dueAt, releaseAt, blockers, chats, links } };
  };
  const match = (kind) => (url) => (url.startsWith(`https://demo.example.test/${kind}/`) ? url.split("/").at(-1) : null);

  api.credential({ id: "account", name: "示例账号", async login() { return { user: "demo" }; }, provides: {} });
  api.object({
    kind: "story", label: "需求单", match: match("stories"),
    statuses: { active: "进行中", online: "已上线", dropped: "不做了" }, final: ["online", "dropped"],
    async read(ctx, key) { await signedIn(ctx, [key]); return state("stories", key); },
    async readMany(ctx, keys) {
      await signedIn(ctx, keys);
      return keys.map((key) => { try { return { key, state: state("stories", key) }; } catch (e) { return { key, error: e.message }; } });
    },
    async workflow(_ctx, key) { return system().stories[key].process === "client" ? CLIENT : WEB; },
    // 这个系统的规矩：阶段过了计划日期算延期；提测了还没有合并的开发单算缺东西。system.json 的 assess 让它变慢、报错或乱给。
    signals: { late: "延期", unmerged: "开发单没合并" },
    async assess(_ctx, facts) {
      writeFileSync(file("asked.json"), JSON.stringify([...load("asked.json", []), facts]));
      const mode = system().assess;
      if (mode === "hang") await new Promise(() => {});
      if (mode === "throw") throw new Error("规则服务没有响应");
      if (mode === "unknown") return [{ id: "whatever" }];
      const late = (facts.facts.stages ?? []).filter((s) => s.due && s.due < facts.today);
      const open = facts.item.objects.filter((o) => o.kind === "demoflow:build" && !o.final);
      return [
        ...(late.length ? [{ id: "late", detail: `计划 ${late[0].due} 完成`, people: late.flatMap((s) => s.owners ?? []), tone: "danger", evidence: [{ text: `${facts.stayedDays[late[0].id] ?? 0} 个工作日前到这一段`, url: facts.link }] }] : []),
        ...(open.length && facts.facts.stages?.some((s) => s.id === "qa") ? [{ id: "unmerged", label: `还有 ${open.length} 张开发单没合并` }] : []),
      ];
    },
  });
  api.object({
    kind: "build", label: "开发单", match: match("builds"), statuses: { open: "开发中", merged: "已合并" }, final: ["merged"],
    async read(ctx, key) { await signedIn(ctx, [key]); return state("builds", key); },
  });
  api.object({
    kind: "release", label: "发布单", match: match("releases"), poll: { minutes: 5 },
    statuses: { open: "发布中", released: "已发布", rolledback: "已回滚" }, final: ["released", "rolledback"],
    async read(ctx, key) { await signedIn(ctx, [key]); return state("releases", key); },
    async workflow() { return RELEASE; },
  });
  api.itemProvider({
    id: "stories", label: "需求单", targetHint: "项目名，例如 shop", object: "story",
    statuses: { active: "active", online: "done", dropped: "cancelled" },
    async pull(ctx, { target, cursor }) {
      await signedIn(ctx, `pull ${target}`);
      const all = Object.entries(system().stories).filter(([, s]) => s.project === target && (!cursor || s.updatedAt > cursor));
      return { done: true, cursor: all.map(([, s]) => s.updatedAt).sort().at(-1) ?? cursor,
        items: all.map(([key, s]) => ({ key, title: s.title, status: s.status, url: `https://demo.example.test/stories/${key}`, assignee: s.assignee, parentKey: s.parent, summary: s.summary, updatedAt: s.updatedAt })) };
    },
  });
  api.hook({ name: "changed", handle: (_ctx, req) => ({ refresh: [JSON.parse(req.body)] }) });
}
