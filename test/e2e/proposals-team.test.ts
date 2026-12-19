/**
 * 场景 B 端到端（docs/v2/restructure/proposals.md §3.4，第 4 期 P16）：三个真实登录的人，实例管理员全程离线。
 * 成员小王从“我的技能”提给周报小组，空间管理者小陈从收到的通知进统一详情采纳；成员自己的审批和后台任务仍归成员；
 * 记忆、Wiki、口径、材料四种晋升在同一列表决定；全库只有管理员恢复后按源范围采纳。
 *
 * 演示服务是 `node scripts/doc-screens.ts --serve --scenario=b`（先 `pnpm run build`），由这里起停和清理；浏览器按
 * scripts/screens.ts 选（CHROMIUM，否则 playwright 自带的 chromium），本机缺浏览器或构建时跳过并写回执；CI 必须执行。浏览器的请求
 * 都走真实服务，不伪造接口；运行走真实的队列和工具，只有模型是 test/e2e/proposals-team/agent.ts 的固定答复。
 * 回执、截图在 `$OMEM_ARTIFACTS/P16/`（没有就在系统临时目录），report.ts 按网页 / HTTP / 真实调度 / 测试模型分别计数。
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { APPROVE_MARK, CHECK_MARK, CHECK_RESULT, NOTE_TITLE } from "./proposals-team/marks.ts";
import { artifactsDir, Report, type Channel } from "./proposals-team/report.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const AGENT = join(ROOT, "test/e2e/proposals-team/agent.ts");

/** The browser as scripts/screens.ts picks it, checked before anything starts. */
function findBrowser(): { ok: true; source: string; path: string } | { ok: false; reason: string } {
  const configured = process.env.CHROMIUM;
  if (configured) return existsSync(configured) ? { ok: true, source: "CHROMIUM", path: configured } : { ok: false, reason: "无可用浏览器：CHROMIUM 指向的文件不存在" };
  let path = "";
  try { path = chromium.executablePath(); } catch (e) { return { ok: false, reason: `无可用浏览器：playwright 默认浏览器取不到路径（${(e as Error).message.slice(0, 120)}）` }; }
  return path && existsSync(path) ? { ok: true, source: "playwright 默认 chromium", path } : { ok: false, reason: "无可用浏览器：playwright 默认浏览器没有安装（npx playwright install chromium）" };
}

/**
 * The build the demo server and the page come from. Missing, the scenario is not run, as without a browser: `check`
 * runs the tests before it builds, and a fresh clone with playwright's chromium would otherwise fail there.
 */
function findBuild(): { ok: true } | { ok: false; reason: string } {
  const missing = ["web/dist/index.html", "dist/src/cli.js"].filter((built) => !existsSync(join(ROOT, built)));
  return missing.length ? { ok: false, reason: `没有构建产物：${missing.join("、")}（先 pnpm run build）` } : { ok: true };
}

const browserFound = findBrowser();
const build = findBuild();
const found = !browserFound.ok ? browserFound : !build.ok ? build : browserFound;
const mustRun = process.env.OMEM_REQUIRE_TEAM_BROWSER === "1";
const report = new Report(artifactsDir());
const STEPS = ["建场景", "成员提", "管理者采纳", "冲突与失权", "成员自己的审批", "成员后台任务", "四种晋升", "全库与现有部署"];

type Who = "member" | "manager" | "second" | "admin";
type Receipt = {
  url: string; home: string; agent: string | null;
  spaces: { team: string; library: string; personal: string };
  users: Record<Who, string>; tokens: Record<Who, string>;
  skills: { offered: string; expiring: string; conflict: string; handover: string };
  proposals: { expiring: string };
  private: { marker: string; secret: string };
  sources: { memory: string; page: string; metric: string; metricPath: string; metricText: string; material: string; wide: string; meeting: string };
  spec: string;
};

describe.skipIf(!found.ok)("场景 B：三人小团队，实例管理员离线", () => {
  let child: ChildProcess | null = null;
  let R: Receipt;
  let browser: Browser;
  const pages = {} as Record<Who, Page>;
  let db: DatabaseSync;
  let log = "";
  const failed = new Set<number>();

  // ---- the server, the people, the checks ----------------------------------------------------
  function stop(proc: ChildProcess | null) {
    if (!proc?.pid || proc.exitCode !== null) return;
    if (process.platform === "win32") { try { execFileSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* gone */ } }
    else proc.kill("SIGKILL");
  }
  async function start(args: string[], env: Record<string, string>, ready: (out: string) => string | null, ms: number): Promise<{ proc: ChildProcess; line: string }> {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST") && k !== "NODE_ENV")) as Record<string, string>;
    const proc = spawn(process.execPath, args, { cwd: ROOT, env: { ...clean, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const line = await new Promise<string>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error(`演示服务 ${ms / 1000} 秒内没有就绪：\n${out.slice(-2000)}`)), ms);
      const take = (d: Buffer) => {
        out += d.toString();
        log += d.toString();
        const hit = ready(out);
        if (hit) { clearTimeout(timer); ok(hit); }
      };
      proc.stdout!.on("data", take);
      proc.stderr!.on("data", (d: Buffer) => { log += d.toString(); out += d.toString(); });
      proc.on("exit", (code) => { clearTimeout(timer); fail(new Error(`演示服务退出了（${code}）：\n${out.slice(-3000)}`)); });
    });
    proc.removeAllListeners("exit");
    return { proc, line };
  }
  async function api<T = any>(who: Who, method: string, path: string, body?: unknown, base = R.url): Promise<{ status: number; body: T }> {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${R.tokens[who]}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, body: parsed as T };
  }
  const ok = async <T = any>(who: Who, method: string, path: string, body?: unknown) => {
    const r = await api<T>(who, method, path, body);
    if (r.status >= 400) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`);
    return r.body;
  };
  const rows = <T = any>(sql: string, ...params: (string | number | null)[]) => db.prepare(sql).all(...params) as T[];
  const row = <T = any>(sql: string, ...params: (string | number | null)[]) => db.prepare(sql).get(...params) as T | undefined;
  async function until<T>(what: string, fn: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
    const end = Date.now() + ms;
    let last: unknown;
    for (;;) {
      try { const v = await fn(); if (v) return v as NonNullable<T>; } catch (e) { last = e; }
      if (Date.now() > end) throw new Error(`等不到：${what}${last ? `（${(last as Error).message}）` : ""}`);
      await sleep(400);
    }
  }
  /** Where each page's server is: the demo server, or the restarted one in step 8. */
  const bases = new WeakMap<Page, string>();
  async function login(who: Who, base = R.url): Promise<Page> {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN", reducedMotion: "reduce" });
    await ctx.addInitScript(() => { if (!localStorage.getItem("omem-space")) localStorage.setItem("omem-space", "weekly"); });
    const page = await ctx.newPage();
    await page.goto(`${base}/?token=${encodeURIComponent(R.tokens[who])}#/`);
    await page.waitForFunction(() => !location.search.includes("token=") && !!localStorage.getItem("omem-token"));
    bases.set(page, base);
    return page;
  }
  /** A fresh load of the address, the way opening a link does: no list kept from the page before. */
  const go = async (page: Page, hash: string) => {
    await page.goto("about:blank");
    await page.goto(`${bases.get(page) ?? R.url}/${hash.startsWith("#") ? hash : `#${hash}`}`);
  };
  const shot = (page: Page, name: string) => page.screenshot({ path: join(report.dir, `${name}.png`) }).catch(() => {});
  /** Playwright's own waits: the element shows within the time, or none is there now. */
  const visible = (l: Locator, ms = 10_000) => l.first().waitFor({ state: "visible", timeout: ms });
  const none = async (l: Locator) => expect(await l.count()).toBe(0);
  const check = (n: number, channel: Channel, label: string, fn: () => unknown) => report.check(n, channel, label, fn);
  /** Pending skill-share questions of one offer. */
  const shareAsk = (proposal: string) => row<{ id: string; user_id: string; context: string }>(
    "select id,user_id,context from asks where status='pending' and json_extract(context,'$.handler')='skill-share' and json_extract(context,'$.shareProposal')=?", proposal);
  const answerers = (askId: string) => {
    const a = row<{ user_id: string }>("select user_id from asks where id=?", askId)!;
    return [a.user_id, ...rows<{ user_id: string }>("select user_id from ask_other_recipients where ask_id=?", askId).map((r) => r.user_id)].sort();
  };
  const shareOf = (name: string) => row<{ id: string; status: string; resolved_by: string | null }>(
    "select id,status,resolved_by from profile_proposals where kind='share' and json_extract(body,'$.from')=? and json_extract(body,'$.source')=? order by created_at desc", R.users.member, name);
  const teamSkill = (name: string) => join(R.home, "library", "_skills", name, "SKILL.md");
  const offer = (name: string, body: string) => ok<{ id: string; applied: boolean }>("member", "POST", `/api/my/skills/${name}/share`, { to: R.spaces.team, body, note: "团队里也用得上" });

  /** One step of the table: skipped when a step it builds on failed, recorded either way. */
  function step(n: number, needs: number[], fn: () => Promise<void>, ms = 180_000) {
    it(`${n} ${STEPS[n - 1]}`, async (ctx) => {
      report.begin(n, STEPS[n - 1]);
      const broken = needs.filter((x) => failed.has(x));
      if (broken.length) { failed.add(n); report.end(n, "skip", `依赖的第 ${broken.join("、")} 步失败`); ctx.skip(); return; }
      try { await fn(); report.end(n, "pass"); } catch (e) {
        failed.add(n);
        report.end(n, "fail", (e as Error).message.slice(0, 600));
        for (const p of Object.values(pages)) await shot(p, `fail-step${n}-${Math.random().toString(36).slice(2, 6)}`);
        throw e;
      }
    }, ms);
  }

  /** With a browser there, a start that fails is a failure of every step (the design: not turned into a skip). */
  let startFailure = "";
  beforeAll(async () => {
    try { await setUp(); } catch (e) { startFailure = (e as Error).message.slice(0, 600); throw e; }
  }, 300_000);
  async function setUp() {
    report.env["浏览器"] = found.ok ? found.source : "";
    report.env["演示服务"] = "node scripts/doc-screens.ts --serve --scenario=b";
    report.env["模型"] = "测试模型（test/e2e/proposals-team/agent.ts 的固定答复），不是外部真实模型；运行的队列、分派、工具和审批是真实的";
    const t0 = Date.now();
    const { proc, line } = await start(["scripts/doc-screens.ts", "--serve", "--scenario=b"], { SCENARIO_B_AGENT: AGENT, DEMO_PORT: "0" },
      (out) => out.split("\n").find((l) => l.startsWith("[scenario-b] ")) ?? null, 240_000);
    child = proc;
    R = JSON.parse(line.slice("[scenario-b] ".length));
    report.env["启动用时"] = `${Math.round((Date.now() - t0) / 1000)} 秒`;
    db = new DatabaseSync(join(R.home, "omem.db"), { readOnly: true });
    browser = await chromium.launch(found.ok && found.source === "CHROMIUM" ? { executablePath: found.path } : {});
    report.env["浏览器版本"] = browser.version();
  }

  afterAll(async () => {
    if (startFailure) STEPS.forEach((t, i) => { if (!report.steps.has(i + 1)) { report.begin(i + 1, t); report.end(i + 1, "fail", `启动失败：${startFailure}`); } });
    const out = report.write();
    // Only the end of the server's log, without the demo tokens it printed.
    writeFileSync(join(report.dir, "server-tail.log"), log.slice(-20_000).replace(/^\[scenario-b\] .*$/m, "[scenario-b] （回执含演示令牌，不写进日志）").replace(/token=[\w-]+/g, "token=…"));
    console.log(`场景 B 回执：${out.md}`);
    try { await browser?.close(); } catch { /* closed */ }
    try { db?.close(); } catch { /* closed */ }
    stop(child);
    // The demo data sits in vitest's per-run temp root, which goes away after the run in any case.
    if (R?.home) { await sleep(1500); try { rmSync(R.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* still held: left to the run's root */ } }
  }, 60_000);

  // ---- 1 ------------------------------------------------------------------------------------
  step(1, [], async () => {
    for (const who of ["member", "manager", "second"] as Who[]) {
      const me = await ok(who, "GET", "/api/me");
      await check(1, "http", `${who} 用自己的令牌登录，是 ${R.users[who]}（成员）`, () => expect(me).toMatchObject({ id: R.users[who], role: "member" }));
    }
    const members = await ok<{ id: string; spaceRole: string }[]>("manager", "GET", `/api/spaces/${R.spaces.team}/members`);
    await check(1, "http", "周报小组：小王编辑、小陈管理、小赵编辑；实例管理员不在空间里", () => {
      expect(Object.fromEntries(members.map((m) => [m.id, m.spaceRole]))).toEqual({ [R.users.member]: "editor", [R.users.manager]: "manager", [R.users.second]: "editor" });
    });
    await check(1, "data", "实例管理员保留角色（不是删掉管理员来改路由）", async () => {
      expect(row<{ role: string; status: string }>("select role,status from users where id=?", R.users.admin)).toEqual({ role: "owner", status: "active" });
    });
    await check(1, "data", "管理员不在线：没有网页会话，测试不为管理员开浏览器（第 8 步前）", () => {
      expect(rows("select 1 from auth_sessions where user_id=?", R.users.admin)).toEqual([]);
    });
    for (const who of ["member", "manager", "second"] as Who[]) pages[who] = await login(who);
    await check(1, "web", "三人在各自的浏览器里登录，页面认出的是本人", async () => {
      for (const who of ["member", "manager", "second"] as Who[]) {
        const me = await pages[who].evaluate(async () => (await fetch("/api/me", { headers: { authorization: `Bearer ${localStorage.getItem("omem-token")}` } })).json());
        expect(me.id).toBe(R.users[who]);
      }
    });
  });

  // ---- 2 ------------------------------------------------------------------------------------
  let shareId = "", shareAskId = "";
  const TEAM_BODY = "团队周报分三段：本周做完的、卡住的（写清在等谁）、下周要做的。";
  step(2, [1], async () => {
    const page = pages.member;
    await go(page, `#/agents?tab=skills&mine=${R.skills.offered}`);
    await page.getByRole("button", { name: "提给团队" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("combobox", { name: "落点" }).click();
    await page.getByRole("option", { name: /周报小组/ }).click();
    await dialog.getByRole("textbox", { name: "正文" }).fill(TEAM_BODY);
    await dialog.getByRole("textbox", { name: "为什么提给团队" }).fill("组里每周都要交周报");
    await shot(page, "2-member-share-dialog");
    await dialog.getByRole("button", { name: "提给团队" }).click();
    await check(2, "web", "成员在“我的技能”编辑公开版并提给周报小组，页面说等采纳", () => visible(page.getByText(/已提给团队（空间「周报小组」）/).first()));
    const offered = await until("提议入库", () => shareOf(R.skills.offered));
    shareId = offered.id;
    const ask = await until("管理者的卡", () => shareAsk(shareId));
    shareAskId = ask.id;
    await check(2, "data", "决定名单只有本地管理者小陈：实例管理员和编辑小赵都没有这项决定", () => {
      expect(answerers(shareAskId)).toEqual([R.users.manager]);
      expect(rows("select 1 from asks where status='pending' and json_extract(context,'$.shareProposal')=? and user_id in (?,?)", shareId, R.users.admin, R.users.second)).toEqual([]);
    });
    await check(2, "data", "管理者收到自己的通知；管理员和小赵没有", () => {
      expect(rows<{ user_id: string }>("select user_id from notifications where json_extract(context,'$.askId')=?", shareAskId).map((r) => r.user_id)).toEqual([R.users.manager]);
    });
    const mine = await ok<{ entries: any[] }>("member", "GET", "/api/proposals?kind=skill.share&state=pending");
    const theirs = await ok<{ entries: any[] }>("manager", "GET", "/api/proposals?state=pending&limit=100");
    await check(2, "http", "统一列表里提议人和管理者看到的是同一条 pending 记录", () => {
      const a = mine.entries.find((p) => p.ref.id === shareId), b = theirs.entries.find((p) => p.ref.id === shareId);
      expect(a).toMatchObject({ ref: { kind: "skill.share", id: shareId }, state: "pending", to: { level: "space", spaceId: R.spaces.team } });
      expect(b).toMatchObject({ ref: a.ref, state: "pending", version: a.version });
    });
    const detail = await ok("manager", "GET", `/api/proposals/skill.share/${shareId}`);
    await check(2, "http", "管理者的详情只有公开版：没有私有原稿、附件版本和运行", () => {
      const text = JSON.stringify(detail);
      expect(text).not.toContain(R.private.marker);
      expect(detail.proposal.change).not.toHaveProperty("sourceVersion");
      expect(detail.proposal.origin.runId).toBeNull();
      expect(detail.diff[0].after).toBe(TEAM_BODY);
      expect(detail.actions).toEqual(["adopt", "reject"]);
    });
    await go(page, "#/evolution?view=mine");
    await check(2, "web", "成员的进化页“我提出的”里有这条，等决定", () => visible(page.getByRole("button", { name: new RegExp(`${R.skills.offered}`) }).first()));
    await shot(page, "2-member-mine");
    await go(pages.manager, "#/evolution");
    await check(2, "web", "管理者的进化页“待决定”里有同一条，标着等你定", async () => {
      const item = pages.manager.getByRole("button", { name: new RegExp(R.skills.offered) }).first();
      await visible(item);
      expect(await item.innerText()).toContain("等你定");
    });
    await shot(pages.manager, "2-manager-decide-list");
  });

  // ---- 3 ------------------------------------------------------------------------------------
  step(3, [2], async () => {
    const page = pages.manager;
    const notes = await ok<{ notifications: { askId?: string; link: string | null; title: string }[] }>("manager", "GET", "/api/notifications");
    const first = notes.notifications.find((n) => n.askId === shareAskId);
    await check(3, "http", "管理者收到首次通知，带着可以打开的链接", () => expect(first?.link).toBeTruthy());
    report.note(`首次通知的链接形如 ${first!.link!.replace(shareAskId, "<askId>")}（旧卡地址，由网页桥接进统一详情）`);
    await go(page, first!.link!);
    await page.waitForURL(/#\/evolution\?proposal=/);
    const q = new URLSearchParams(page.url().split("?")[1]);
    await check(3, "web", "从通知的实际链接进统一详情：地址带 ref、ask 和 version", () => {
      expect(q.get("proposal")).toBe(`skill.share:${shareId}`);
      expect(q.get("ask")).toBe(shareAskId);
      expect(q.get("version")).toBeTruthy();
    });
    const sheet = page.getByRole("dialog");
    await check(3, "web", "详情里是团队版正文的对照和采纳、不采纳两个动作", async () => {
      await visible(sheet.getByText(TEAM_BODY).first());
      await visible(sheet.getByRole("button", { name: "采纳", exact: true }));
      await visible(sheet.getByRole("button", { name: "不采纳", exact: true }));
    });
    await shot(page, "3-manager-detail");
    await sheet.getByRole("button", { name: "采纳", exact: true }).click();
    await check(3, "web", "点采纳后详情显示已采纳", () => visible(sheet.getByText("已采纳").first(), 15_000));
    await shot(page, "3-manager-adopted");
    await check(3, "data", "团队技能写进 _skills，是公开版", () => {
      const text = readFileSync(teamSkill(R.skills.offered), "utf8");
      expect(text).toContain(TEAM_BODY);
      expect(text).not.toContain(R.private.marker);
    });
    await check(3, "data", "技能挂到周报小组（空间设置的 skills）", () => expect(JSON.parse(row<{ settings: string }>("select settings from spaces where id=?", R.spaces.team)!.settings).skills).toContain(R.skills.offered));
    const own = await ok<{ skills: { name: string }[] }>("member", "GET", "/api/my/skills");
    await check(3, "http", "成员原来的个人副本收掉了", () => expect(own.skills.map((s) => s.name)).not.toContain(R.skills.offered));
    await check(3, "http", "原表同一条记录：已采纳，采纳人是小陈", async () => {
      expect(shareOf(R.skills.offered)).toEqual({ id: shareId, status: "applied", resolved_by: R.users.manager });
      const d = await ok("member", "GET", `/api/proposals/skill.share/${shareId}`);
      expect(d.proposal).toMatchObject({ state: "applied", decided: { by: R.users.manager }, resultRefs: [`skill:${R.skills.offered}`] });
    });
    await check(3, "data", "提议人只收到一条结果通知，别人没有", () => {
      const got = rows<{ user_id: string }>("select user_id from notifications where title like ? and title like '%采纳%'", `%${R.skills.offered}%`);
      expect(got.map((r) => r.user_id)).toEqual([R.users.member]);
    });
    const again = await api("manager", "POST", `/api/proposals/skill.share/${shareId}/decide`, { version: q.get("version"), askId: shareAskId, action: "adopt", note: "" });
    const card = await api("manager", "POST", `/api/asks/${shareAskId}/answer`, { choice: 0 });
    await check(3, "http", "重答返回 409（统一决定接口和原卡都是）", () => { expect(again.status).toBe(409); expect(card.status).toBe(409); });

    // The sample near its deadline: the nightly sweep's reminder, opened from its own link.
    const remind = notes.notifications.find((n) => n.title === "技能提议即将到期");
    await check(3, "http", "另一条待采纳的样例触发了到期提醒，发给管理者", () => expect(remind?.link).toBeTruthy());
    const expiringAsk = shareAsk(R.proposals.expiring)!.id;
    await go(page, remind!.link!);
    await page.waitForURL(/#\/evolution\?proposal=/);
    await check(3, "web", "到期提醒的链接进的是同一个统一详情路由", async () => {
      const r = new URLSearchParams(page.url().split("?")[1]);
      expect(r.get("proposal")).toBe(`skill.share:${R.proposals.expiring}`);
      expect(r.get("ask")).toBe(expiringAsk);
      await visible(page.getByRole("dialog").getByRole("button", { name: "采纳", exact: true }));
    });
    await shot(page, "3-manager-expiry-detail");
    // The saved old card of the adopted offer, and the detail link it bridged to.
    await go(page, `#/ui/${shareAskId}`);
    await check(3, "web", "保存的旧 #/ui/:askId 显示已经结束（已回答或已失效），没有可以再点的采纳", async () => {
      await visible(page.getByText(/^(已回答|这个提问已经失效了)$/).first());
      await none(page.getByRole("button", { name: "采纳", exact: true }));
    });
    await go(page, `#/evolution?proposal=${encodeURIComponent(`skill.share:${shareId}`)}&ask=${shareAskId}&version=${encodeURIComponent(q.get("version")!)}`);
    await check(3, "web", "带旧凭据的详情地址显示失效，不按旧版本采纳", () => visible(page.getByText("这个链接里的提议已经失效")));
    const stale = await api("manager", "GET", `/api/proposals/skill.share/${shareId}?ask=${shareAskId}&version=${encodeURIComponent(q.get("version")!)}`);
    await check(3, "http", "带旧 ask 的详情接口返回 409", () => expect(stale.status).toBe(409));
    await shot(page, "3-manager-stale-link");
  });

  // ---- 4 ------------------------------------------------------------------------------------
  step(4, [1], async () => {
    const page = pages.manager;
    // a. The attachment changed after the offer: the old version cannot be adopted, the source stays.
    const p3 = (await offer(R.skills.conflict, "团队风险清单：每条写清影响和应对。")).id;
    const a3 = (await until("风险清单的卡", () => shareAsk(p3))).id;
    await go(page, `#/evolution?proposal=${encodeURIComponent(`skill.share:${p3}`)}`);
    const sheet = page.getByRole("dialog");
    await visible(sheet.getByRole("button", { name: "采纳", exact: true }));
    const before = await ok("member", "GET", `/api/my/skills/${R.skills.conflict}`);
    await ok("member", "PUT", `/api/my/skills/${R.skills.conflict}`, { description: before.description, body: before.body, files: { "references/例子.md": "延期：接口联调晚三天（改过）。" } });
    await sheet.getByRole("button", { name: "采纳", exact: true }).click();
    await check(4, "web", "原附件改过后，打开着的旧版本采纳被拒（409 的冲突提示）", () => visible(sheet.getByText("没有做成：提议在这期间变了"), 15_000));
    await shot(page, "4a-attachment-conflict");
    await check(4, "http", "源保留：个人技能还在，没有团队技能，记录仍等决定", async () => {
      expect((await api("member", "GET", `/api/my/skills/${R.skills.conflict}`)).status).toBe(200);
      expect(existsSync(teamSkill(R.skills.conflict))).toBe(false);
      expect(shareOf(R.skills.conflict)?.status).toBe("pending");
    });
    // b. Offered again: the old card lapses, its link and question no longer decide.
    const re = await offer(R.skills.conflict, "团队风险清单（新版）：每条写清影响、应对和负责人。");
    const a3b = (await until("重提后的新卡", () => { const a = shareAsk(p3); return a && a.id !== a3 ? a : null; })).id;
    await check(4, "http", "重提是同一条记录，旧卡作废、换了新卡", () => {
      expect(re.id).toBe(p3);
      expect(row<{ status: string }>("select status from asks where id=?", a3)?.status).toBe("cancelled");
    });
    await go(page, `#/ui/${a3}`);
    await check(4, "web", "旧卡地址显示失效", () => visible(page.getByText(/失效/).first()));
    const oldDecide = await api("manager", "POST", `/api/proposals/skill.share/${p3}/decide`, { version: (await ok("manager", "GET", `/api/proposals/skill.share/${p3}`)).proposal.version, askId: a3, action: "adopt", note: "" });
    await check(4, "http", "拿旧卡的 askId 决定返回 409", () => expect(oldDecide.status).toBe(409));
    report.note(`重提后的新卡 ${a3b ? "已发出" : "没发出"}，风险清单这条留着等决定`);

    // c. The manager changes: a new manager is not on the old card; the old manager's button fails once revoked.
    const p4 = (await offer(R.skills.handover, "团队交接：写清进度、卡点和联系人。")).id;
    const a4 = (await until("交接的卡", () => shareAsk(p4))).id;
    await ok("manager", "PUT", `/api/spaces/${R.spaces.team}/members/${R.users.second}`, { role: "manager" });
    const late = await api("second", "GET", `/api/ui/${a4}`);
    const lateDecide = await api("second", "POST", `/api/asks/${a4}/answer`, { choice: 0 });
    await check(4, "http", "后加的管理者小赵不在旧卡名单里：打不开、答不了", () => {
      expect(late.status).toBe(404);
      expect([403, 404]).toContain(lateDecide.status);
    });
    await go(pages.second, `#/ui/${a4}`);
    await check(4, "web", "小赵打开旧卡没有采纳按钮", () => none(pages.second.getByRole("button", { name: "采纳", exact: true })));
    await go(page, `#/evolution?proposal=${encodeURIComponent(`skill.share:${p4}`)}`);
    await visible(sheet.getByRole("button", { name: "采纳", exact: true }));
    await ok("second", "PUT", `/api/spaces/${R.spaces.team}/members/${R.users.manager}`, { role: "editor" });
    await sheet.getByRole("button", { name: "采纳", exact: true }).click();
    await check(4, "web", "小陈被撤权后，打开着的采纳按钮失败", () => visible(page.getByText(/你不能(决定|查看)/).first(), 15_000));
    await shot(page, "4c-revoked-button");
    await check(4, "http", "撤权后没有写入：仍等决定，没有团队技能", () => {
      expect(shareOf(R.skills.handover)?.status).toBe("pending");
      expect(existsSync(teamSkill(R.skills.handover))).toBe(false);
    });
    // d. Back to two managers; a new card goes to both, and of two concurrent decisions one writes.
    await ok("second", "PUT", `/api/spaces/${R.spaces.team}/members/${R.users.manager}`, { role: "manager" });
    await offer(R.skills.handover, "团队交接（新版）：写清进度、卡点、联系人和下一步。");
    const a4b = (await until("交接的新卡", () => { const a = shareAsk(p4); return a && a.id !== a4 ? a : null; })).id;
    await check(4, "data", "新卡发给现在的两位管理者", () => expect(answerers(a4b)).toEqual([R.users.manager, R.users.second].sort()));
    const version = (await ok("manager", "GET", `/api/proposals/skill.share/${p4}`)).proposal.version;
    const both = await Promise.all((["manager", "second"] as Who[]).map((who) => api(who, "POST", `/api/proposals/skill.share/${p4}/decide`, { version, askId: a4b, action: "adopt", note: "" })));
    await check(4, "http", "两人同时采纳只有一次成功，另一次 409", () => expect(both.map((r) => r.status).sort()).toEqual([200, 409]));
    await check(4, "http", "只写了一次：一份团队技能、一个采纳人、提议人一条结果", () => {
      const winner = both[0].status === 200 ? R.users.manager : R.users.second;
      expect(shareOf(R.skills.handover)).toMatchObject({ status: "applied", resolved_by: winner });
      expect(readFileSync(teamSkill(R.skills.handover), "utf8")).toContain("团队交接（新版）");
      expect(rows("select 1 from notifications where user_id=? and title like ? and title like '%采纳%'", R.users.member, `%${R.skills.handover}%`)).toHaveLength(1);
    });
  });

  // ---- 5 ------------------------------------------------------------------------------------
  let conversation = "";
  step(5, [1], async () => {
    if (!R.agent) throw new Error("演示服务没有带测试 Agent 启动");
    const page = pages.member;
    await go(page, "#/ask");
    const box = page.getByPlaceholder(/提问或交代事情/);
    await box.fill(`${APPROVE_MARK}把本周的核对记成周报小组的材料`);
    await box.press("Enter");
    const ask = await until("成员的审批卡", () => row<{ id: string; run_id: string; status: string }>(
      "select id,run_id,status from asks where tool='save_note' and status='pending' and user_id=?", R.users.member), 90_000);
    const turn = row<{ kind: string; user_id: string; beneficiary_id: string; identity_id: string; ai: string | null; input: string }>("select kind,user_id,beneficiary_id,identity_id,ai,input from runs where id=?", ask.run_id)!;
    conversation = JSON.parse(turn.input).conversationId;
    await check(5, "sched", "成员的对话轮经真实队列跑起来（为小王、以小王的身份），工具调用在宿主停下等批准", () => expect(turn).toMatchObject({ kind: "ask", user_id: R.users.member, beneficiary_id: R.users.member, identity_id: R.users.member }));
    await check(5, "model", "这一轮用的是测试模型（scenario-b），不是外部模型", () => expect(JSON.parse(turn.ai ?? "{}").profile).toBe("scenario-b"));
    await check(5, "data", "审批卡只给成员：名单只有小王，管理员和小陈都没有", () => {
      expect(answerers(ask.id)).toEqual([R.users.member]);
      expect(rows("select 1 from notifications where json_extract(context,'$.askId')=? and user_id<>?", ask.id, R.users.member)).toEqual([]);
    });
    const peek = await api("manager", "GET", `/api/ui/${ask.id}`);
    const steal = await api("manager", "POST", `/api/asks/${ask.id}/answer`, { approved: true });
    await check(5, "http", "小陈打不开也答不了这张卡", () => { expect(peek.status).toBe(404); expect([403, 404]).toContain(steal.status); });
    await go(page, `#/ui/${ask.id}`);
    await shot(page, "5-member-approval");
    await page.getByRole("button", { name: "批准", exact: true }).click();
    await check(5, "web", "成员在自己的页面上批准（管理员离线不影响）", () => visible(page.getByText("已回答").first(), 15_000));
    const note = await until("批准后宿主执行了工具", () => row<{ space_id: string }>("select space_id from sources where title=? and deleted_at is null", NOTE_TITLE), 30_000);
    await check(5, "sched", "批准后由宿主执行原调用：材料存进周报小组", () => expect(note.space_id).toBe(R.spaces.team));
    await check(5, "data", "这张卡由小王本人答的", () => expect(row<{ answered_by: string }>("select answered_by from asks where id=?", ask.id)?.answered_by).toBe(R.users.member));
  });

  // ---- 6 ------------------------------------------------------------------------------------
  step(6, [5], async () => {
    const page = pages.member;
    await go(page, `#/ask/${conversation}`);
    const box = page.getByPlaceholder(/提问或交代事情/);
    await box.fill(`/as ${R.spec} ${CHECK_MARK}核对周报小组本周的进度`);
    await box.press("Enter");
    await check(6, "web", "成员在对话里用 /as 排了一个后台任务，页面说结果会发回来", () => visible(page.getByText(/已交给 weekly-check/).first(), 15_000));
    const job = await until("后台任务跑完", () => row<any>(
      "select id,kind,status,user_id,beneficiary_id,identity_id,payer_id,ai,input from runs where kind='agent' and user_id=? and json_extract(input,'$.spec')=? and status in ('done','failed')", R.users.member, R.spec), 90_000);
    await check(6, "sched", "后台任务经真实队列跑完", () => expect(job.status).toBe("done"));
    // 小王 has no login of his own in the demo; his grant (members.assist) lets a member's run use the machine's login.
    await check(6, "sched", "受益人、身份都是小王；付费人是授权允许的本机登录（小王没有自己的登录）", () => {
      expect(job).toMatchObject({ user_id: R.users.member, beneficiary_id: R.users.member, identity_id: R.users.member, payer_id: R.users.admin });
    });
    report.note("后台任务的付费人是本机登录：演示里小王没有自己的登录，members.assist 允许成员的运行用本机登录；这不是外部真实模型的计费");
    await check(6, "model", "后台任务用的是测试模型，答复是固定的核对结论", () => {
      expect(JSON.parse(job.ai ?? "{}").profile).toBe("scenario-b");
    });
    await check(6, "web", "结论发回成员自己的对话", async () => {
      // The load event precedes the conversation request. Wait for the rendered reply.
      await page.reload();
      await visible(page.getByText(CHECK_RESULT), 30_000);
    });
    await shot(page, "6-member-result");
    await check(6, "data", "带结论的消息和通知只给小王", () => {
      const owners = rows<{ user_id: string }>("select distinct c.user_id from messages m join conversations c on c.id=m.conversation_id where m.text like ?", `%${CHECK_RESULT.slice(0, 12)}%`);
      expect(owners.map((r) => r.user_id)).toEqual([R.users.member]);
      const told = rows<{ user_id: string }>("select distinct user_id from notifications where body like ? or title like ?", `%${CHECK_RESULT.slice(0, 12)}%`, `%${CHECK_RESULT.slice(0, 12)}%`);
      expect(told.every((r) => r.user_id === R.users.member)).toBe(true);
    });
  });

  // ---- 7 ------------------------------------------------------------------------------------
  const adopted: Record<string, any> = {};
  step(7, [1], async () => {
    const S = R.sources, to = { level: "space", spaceId: R.spaces.team };
    const memoryText = "团队周报先写结论，再列依据。";
    const inputs: Record<string, unknown> = {
      "memory.promote": { source: `mem:${S.memory}`, to, content: { kind: "agreement", subject: "周报习惯", content: memoryText, sourceRefs: [], excerpt: { start: 0, end: 6 } } },
      "wiki.promote": { source: `page:${S.page}`, to, content: { slug: "guide/weekly-format", meta: { title: "周报格式", kind: "guide" }, body: "团队周报分三段：做完的、卡住的、下周的。\n", excerpt: { start: 0, end: 6 } } },
      "metric.promote": { source: `src:${S.metric}`, to, content: { path: S.metricPath, text: S.metricText, sourceRefs: [], excerpt: { start: 0, end: 4 } } },
      "source.share": { source: `src:${S.material}`, to, content: { continuous: true, reshare: "space" } },
    };
    // Links to what the team cannot read are refused before anything is recorded.
    const secret = `src:${R.private.secret}#L1-L1`;
    const blocked = [
      await api("member", "POST", "/api/proposals", { kind: "wiki.promote", input: { ...(inputs["wiki.promote"] as object), content: { slug: "guide/leak", meta: { title: "泄露", kind: "guide" }, body: `见[私人记事](${secret})。\n`, excerpt: { start: 0, end: 4 } } } }),
      await api("member", "POST", "/api/proposals", { kind: "memory.promote", input: { ...(inputs["memory.promote"] as object), content: { kind: "agreement", subject: "泄露", content: "见私人记事。", sourceRefs: [secret], excerpt: { start: 0, end: 4 } } } }),
    ];
    await check(7, "http", "团队读不到的链接（私人材料）在提议时就被挡下", () => { for (const b of blocked) expect(b.status, JSON.stringify(b.body)).toBeGreaterThanOrEqual(400); });
    const made: Record<string, any> = {};
    for (const [kind, input] of Object.entries(inputs)) made[kind] = await ok("member", "POST", "/api/proposals", { kind, input });
    made.wide = await ok("member", "POST", "/api/proposals", { kind: "source.share", input: { source: `src:${S.wide}`, to, content: { continuous: true, reshare: "library" } } });
    made.meeting = await ok("member", "POST", "/api/proposals", { kind: "source.share", input: { source: `src:${S.meeting}`, to, content: { continuous: true, reshare: "space" } } });
    await check(7, "http", "四种（材料三份：两份只许到团队、一份许到全库）都等周报小组的管理者决定", () => {
      for (const p of Object.values(made)) expect(p).toMatchObject({ state: "pending", to: { level: "space", spaceId: R.spaces.team } });
    });
    const page = pages.manager;
    await go(page, "#/evolution");
    for (const [key, p] of Object.entries(made)) {
      const item = page.getByRole("button", { name: new RegExp(p.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first();
      await check(7, "web", `管理者在同一个待决定列表里看到「${p.title}」`, () => visible(item, 15_000));
      await item.click();
      const sheet = page.getByRole("dialog");
      await sheet.getByRole("button", { name: "采纳", exact: true }).click();
      await check(7, "web", `采纳「${p.title}」后详情显示已采纳和成果`, async () => {
        await visible(sheet.getByText("已采纳").first(), 15_000);
        await visible(sheet.getByText("采纳的成果"));
      });
      await shot(page, `7-adopted-${key.replace(".", "-")}`);
      adopted[key] = await ok("manager", "GET", `/api/proposals/${p.ref.kind}/${encodeURIComponent(p.ref.id)}`);
      await page.getByRole("button", { name: "返回" }).click();
    }
    const result = (key: string) => (adopted[key].proposal.resultRefs[0] as string).replace(/^\w+:/, "");
    // 记忆
    const mem = (await ok("manager", "GET", `/api/memories/${result("memory.promote")}`)).memory;
    await check(7, "http", "记忆：团队里新写一条，来源链指回个人那条，原条不动", async () => {
      expect(mem).toMatchObject({ spaceId: R.spaces.team, content: memoryText, sourceRefs: [`mem:${S.memory}`] });
      expect((await api("member", "GET", `/api/memories/${S.memory}`)).body.memory).toMatchObject({ status: "active", spaceId: R.spaces.personal });
      expect([403, 404]).toContain((await api("manager", "GET", `/api/memories/${S.memory}`)).status);
    });
    // Wiki
    const wiki = await ok("manager", "GET", `/api/wiki/${R.spaces.team}/page/guide/weekly-format`);
    await check(7, "http", "Wiki：页写进周报小组，源页保留、管理者读不到源页", async () => {
      expect(JSON.stringify(wiki)).toContain("团队周报分三段");
      const [space, ...slug] = S.page.split("/");
      expect((await api("member", "GET", `/api/wiki/${space}/page/${slug.join("/")}`)).status).toBe(200);
      expect([403, 404]).toContain((await api("manager", "GET", `/api/wiki/${space}/page/${slug.join("/")}`)).status);
    });
    // 口径
    const metric = (await ok("manager", "GET", `/api/sources/${result("metric.promote")}`)).source;
    await check(7, "http", "口径：周报小组有了新口径，个人的那份还在", async () => {
      expect(metric).toMatchObject({ spaceId: R.spaces.team, kind: "work" });
      expect((await api("member", "GET", `/api/sources/${S.metric}`)).status).toBe(200);
    });
    // 材料
    const entryId = result("source.share");
    const entry = await ok("manager", "GET", `/api/source-entries/${entryId}`);
    const text = await ok("manager", "GET", `/api/source-entries/${entryId}/text`);
    await check(7, "http", "材料：管理者经条目读到原件正文，正文只有一份，原件本身仍读不到", async () => {
      expect(entry).toMatchObject({ state: "active", originalId: S.material });
      expect(text).toMatchObject({ state: "active" });
      expect(text.text).toContain("先定范围");
      expect(rows("select 1 from sources where title='下周排期草稿'")).toHaveLength(1);
      expect([403, 404]).toContain((await api("manager", "GET", `/api/sources/${S.material}`)).status);
    });
    const found = await ok<{ hits: any[] }>("manager", "GET", `/api/search?q=${encodeURIComponent("先定范围")}&space=${R.spaces.team}`);
    await check(7, "http", "材料：在周报小组里检索得到，命中的是条目", () => expect(JSON.stringify(found)).toContain(entryId));
    // 来源展示 and an unreadable link: the detail names where it came from, the memory's public excerpt shows.
    await go(page, `#/evolution?proposal=${encodeURIComponent(`memory.promote:${made["memory.promote"].ref.id}`)}`);
    await check(7, "web", "来源展示：详情写明是别人提的、从个人到周报小组", async () => {
      const sheet = page.getByRole("dialog");
      await visible(sheet.getByText(/别人提的/).first());
      await visible(sheet.getByText(/个人 → 空间「周报小组」/).first());
    });
    // 撤销条目: the sharer takes the material back; the team can no longer read it, the original stays his.
    await ok("member", "POST", `/api/source-entries/${entryId}/revoke`, { reason: "先收回" });
    await check(7, "http", "撤销条目后管理者读不到正文，原件仍归小王", async () => {
      expect((await ok("manager", "GET", `/api/source-entries/${entryId}`)).state).toBe("revoked");
      const after = await api("manager", "GET", `/api/source-entries/${entryId}/text`);
      expect(after.status >= 400 || (after.body.state === "revoked" && after.body.text === null)).toBe(true);
      expect((await api("member", "GET", `/api/sources/${S.material}`)).status).toBe(200);
    });
    adopted.wideEntry = result("wide");
    adopted.meetingEntry = result("meeting");
  });

  // ---- 8 ------------------------------------------------------------------------------------
  step(8, [7], async () => {
    const teamMemory = (adopted["memory.promote"].proposal.resultRefs[0] as string).slice(4);
    const lib = { level: "library" };
    // The owner of 周会纪要模板 allowed it as far as the team: its space's manager cannot take it on to the library.
    const narrow = adopted.meetingEntry as string;
    const widen = await api("manager", "POST", "/api/proposals", { kind: "source.share", input: { source: `src:${narrow}`, to: lib, content: { continuous: true } } });
    await check(8, "http", "原主人只许到团队的材料，空间管理者不能再提到全库（403，原件主人没有允许）", () => {
      expect(widen.status).toBe(403);
      expect(JSON.stringify(widen.body)).toContain("原件的主人没有允许");
    });
    const toLib = await ok("member", "POST", "/api/proposals", { kind: "memory.promote", input: { source: `mem:${teamMemory}`, to: lib,
      content: { kind: "agreement", subject: "周报习惯", content: "团队周报先写结论，再列依据。", sourceRefs: [], excerpt: { start: 0, end: 6 } } } });
    const wide = await ok("manager", "POST", "/api/proposals", { kind: "source.share", input: { source: `src:${adopted.wideEntry}`, to: lib, content: { continuous: true } } });
    await check(8, "http", "提到全库的两条都交给能管理设置的人（本人），不是空间管理者", () => {
      for (const p of [toLib, wide]) expect(p).toMatchObject({ state: "pending", to: lib, decision: { action: "settings.manage" } });
    });
    for (const p of [toLib, wide]) {
      const d = await api("manager", "POST", `/api/proposals/${p.ref.kind}/${p.ref.id}/decide`, { version: p.version, action: "adopt", note: "" });
      await check(8, "http", `空间管理者小陈不能采纳「${p.title}」`, () => expect([403, 404]).toContain(d.status));
    }
    // The administrator comes back online and decides in the same list. What the source's owner allowed still holds for him.
    const adminWiden = await api("admin", "POST", "/api/proposals", { kind: "source.share", input: { source: `src:${narrow}`, to: lib, content: { continuous: true } } });
    await check(8, "http", "管理员恢复后也不能把只许到团队的材料提到全库", () => expect(adminWiden.status).toBeGreaterThanOrEqual(400));
    report.note(`管理员试着再分享只许到团队的材料：${adminWiden.status} ${String((adminWiden.body as { error?: string })?.error ?? JSON.stringify(adminWiden.body)).slice(0, 80)}`);
    pages.admin = await login("admin");
    const page = pages.admin;
    await go(page, "#/evolution");
    for (const p of [toLib, wide]) {
      const item = page.getByRole("button", { name: new RegExp(p.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) }).first();
      await check(8, "web", `管理员恢复后在待决定里看到「${p.title}」`, () => visible(item, 15_000));
      await item.click();
      const sheet = page.getByRole("dialog");
      await check(8, "web", "详情写明全库是共享空间「团队知识」", () => visible(sheet.getByText(/全库是共享空间「团队知识」/)));
      await sheet.getByRole("button", { name: "采纳", exact: true }).click();
      await visible(sheet.getByText("已采纳").first(), 15_000);
      await shot(page, `8-admin-adopted-${p.ref.kind.replace(".", "-")}`);
      await page.getByRole("button", { name: "返回" }).click();
    }
    const libMemory = (await ok("admin", "GET", `/api/proposals/memory.promote/${toLib.ref.id}`)).proposal.resultRefs[0].slice(4);
    const libEntry = (await ok("admin", "GET", `/api/proposals/source.share/${wide.ref.id}`)).proposal.resultRefs[0].slice(4);
    await check(8, "http", "全库的成果写进团队知识，成员经全库空间读得到", async () => {
      expect((await ok("second", "GET", `/api/memories/${libMemory}`)).memory).toMatchObject({ spaceId: R.spaces.library });
      expect(await ok("second", "GET", `/api/source-entries/${libEntry}`)).toMatchObject({ state: "active", spaceId: R.spaces.library, originalId: R.sources.wide });
    });
    const kinds = await ok<{ id: string }[]>("member", "GET", "/api/proposal-kinds");
    await check(8, "http", "全开时统一页的种类都在（技能、记忆、Wiki、口径、材料）", () => {
      expect(kinds.map((k) => k.id)).toEqual(expect.arrayContaining(["skill.share", "memory.promote", "wiki.promote", "metric.promote", "source.share"]));
    });

    // A module turned off: a page waits for the team, the administrator turns the Wiki module off and the service
    // starts again on the same data, as a deployment does; the unified page then has no such kind to act on.
    // (口径 is one of the kinds the core keeps whatever the switches say, src/app/proposal-code.ts; Wiki's are the module's.)
    const [pageSpace, ...pageSlug] = R.sources.page.split("/");
    const waiting = await ok("member", "POST", "/api/proposals", { kind: "wiki.promote", input: { source: `page:${pageSpace}/${pageSlug.join("/")}`, to: { level: "space", spaceId: R.spaces.team },
      content: { slug: "guide/weekly-checklist", meta: { title: "周报自查清单", kind: "guide" }, body: "交周报前看一遍：结论在前，卡点写清在等谁。\n", excerpt: { start: 0, end: 6 } } } });
    await check(8, "http", "全开时管理者能采纳这条 Wiki 晋升", async () => {
      expect((await ok("manager", "GET", `/api/proposals/wiki.promote/${encodeURIComponent(waiting.ref.id)}`)).actions).toContain("adopt");
    });
    await ok("admin", "PUT", "/api/settings", { modules: { disabled: ["wiki"] } });
    stop(child);
    await sleep(1500);
    const port = await new Promise<number>((done) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => done(p)); }); });
    const base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ["dist/src/cli.js", "serve", "--host", "127.0.0.1", "-p", String(port), "--no-background"], {
      cwd: ROOT, env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST") && k !== "NODE_ENV")), OMEM_HOME: R.home } as Record<string, string>, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout!.on("data", (d: Buffer) => { log += d.toString(); });
    child.stderr!.on("data", (d: Buffer) => { log += d.toString(); });
    R.url = base;
    await until("重启后的服务", async () => (await api("member", "GET", "/api/me")).status === 200, 120_000);
    report.note("第 8 步关模块：管理员经设置接口关掉 Wiki 模块，按部署的做法在同一份数据上用 `dist/src/cli.js serve` 重启（模块开关只在启动时生效）");
    const after = await ok<{ id: string }[]>("member", "GET", "/api/proposal-kinds");
    await check(8, "http", "关掉 Wiki 模块重启后，统一页的种类里没有 Wiki 晋升，别的种类还在", () => {
      const ids = after.map((k) => k.id);
      expect(ids).not.toContain("wiki.promote");
      expect(ids).toEqual(expect.arrayContaining(["skill.share", "memory.promote", "metric.promote", "source.share"]));
    });
    const listed = await ok<{ entries: { ref: { kind: string } }[] }>("manager", "GET", "/api/proposals?limit=200");
    const detail = await api("manager", "GET", `/api/proposals/wiki.promote/${encodeURIComponent(waiting.ref.id)}`);
    const decide = await api("manager", "POST", `/api/proposals/wiki.promote/${encodeURIComponent(waiting.ref.id)}/decide`, { version: waiting.version, action: "adopt", note: "" });
    await check(8, "http", "等着的 Wiki 晋升不再列出，读和采纳都回 409（种类已停用）", () => {
      expect(listed.entries.some((p) => p.ref.kind === "wiki.promote")).toBe(false);
      expect(detail.status).toBe(409);
      expect(decide.status).toBe(409);
    });
    await check(8, "data", "没有写入：团队空间里没有这一页", () => expect(rows("select 1 from pages where space_id=? and slug='guide/weekly-checklist'", R.spaces.team)).toEqual([]));
    pages.manager = await login("manager", base);
    await go(pages.manager, "#/evolution");
    await visible(pages.manager.getByText("待决定").first());
    await sleep(1500);
    await check(8, "web", "重启后管理者的待决定里没有这条 Wiki 晋升，也就没有它的采纳按钮", () => none(pages.manager.getByRole("button", { name: new RegExp(waiting.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) })));
    await go(pages.manager, `#/evolution?proposal=${encodeURIComponent(`wiki.promote:${waiting.ref.id}`)}`);
    await check(8, "web", "直接打开它的详情地址也没有动作（显示失效）", async () => {
      await visible(pages.manager.getByText(/失效|已停用/).first());
      await none(pages.manager.getByRole("button", { name: "采纳", exact: true }));
    });
    await shot(pages.manager, "8-manager-wiki-off");
  }, 300_000);

  it("可用后实际执行：浏览器起来了，八步都执行过", () => {
    expect(browser.isConnected()).toBe(true);
    expect([...report.steps.values()].map((s) => s.outcome)).toEqual(STEPS.map(() => "pass"));
  });
});

it.runIf(!found.ok)("未执行：没有可用浏览器或没有构建产物时整组跳过，并写回执", () => {
  report.unexecuted = found.ok ? null : found.reason;
  STEPS.forEach((t, i) => { report.begin(i + 1, t); report.end(i + 1, "skip", found.ok ? "" : found.reason); });
  const out = report.write();
  const md = readFileSync(out.md, "utf8");
  expect(md).toContain(found.ok ? "" : `未执行：${found.reason}`);
  expect(JSON.parse(readFileSync(out.json, "utf8"))).toMatchObject({ executed: 0, steps: expect.arrayContaining([expect.objectContaining({ outcome: "skip" })]) });
  console.log(`场景 B 未执行（${found.ok ? "" : found.reason}），回执：${out.md}`);
  if (mustRun && !found.ok) throw new Error(`场景 B 必须执行：${found.reason}`);
});
