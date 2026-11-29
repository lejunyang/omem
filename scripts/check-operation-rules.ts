/** Browser regression: node scripts/check-operation-rules.ts (CHROMIUM may override the browser).
 * OMEM_DEMO_URL adds 1440/390 screenshots of the same form on doc-screens.ts --serve demo data.
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
import { createServer } from "vite";
import { answerAsk, listAsks } from "../src/agents/asks.ts";
import { gateOperation } from "../src/agents/command-gate.ts";
import { currentRules } from "../src/agents/operation-policy.ts";
import { saveSkill } from "../src/agents/specs.ts";
import type { ToolContext } from "../src/agents/tools.ts";
import type { OperationRule } from "../src/core/config.ts";
import { one } from "../src/core/db.ts";
import { BROWSER_STEPS_FILE } from "../src/remote/browser-steps.ts";
import { startServer } from "../src/server/http.ts";
import { replayFixture } from "../test/browser-replay-fixtures.ts";
import { overflowIssues, overflowReport } from "./overflow-check.ts";

const f = replayFixture();
const skill = "save-order";
saveSkill(f.app, { name: skill, description: "保存订单", body: "填写并保存", files: { [BROWSER_STEPS_FILE]: JSON.stringify(f.data) } });
await answerAsk(f.app, listAsks(f.app, { status: "pending" })[0]!.id, { by: "owner", choice: 0 });
const skillRule = currentRules(f.app)[0]!;
assert.equal(skillRule.scope?.skill, skill);
const ctx: ToolContext = { app: f.app, runId: null, actor: "agent", role: "assistant", spaceId: "personal", spaces: null, tools: null };
let request = 0;
const gate = () => gateOperation(f.app, ctx,
  { kind: "http", source: "browser", method: "POST", url: `https://${f.site}/orders/1234/save` },
  { browser: { browserId: "desk", present: true, requestKey: `settings-${++request}`, expiresAt: Date.now() + 60_000, skill } });
assert.equal((await gate()).decision, "allow");
const server = await startServer(f.app, { port: 0, quiet: true });
const vite = await createServer({ configFile: "web/vite.config.ts", server: { port: 0, open: false, proxy: { "/api": { target: f.app.baseUrl, ws: true } } } });
let browser;
const pageErrors: string[] = [];
const card = (page: Page) => page.locator("#set-operation-rules");
const last = (page: Page) => card(page).locator(".op").last();
const presentSwitch = (page: Page) => last(page).getByRole("switch", { name: "在场也要问", exact: true });
async function addHttp(page: Page, host: string) {
  await card(page).getByRole("button", { name: "规则", exact: true }).click();
  await last(page).getByRole("radio", { name: "HTTP", exact: true }).click();
  await last(page).getByLabel("主机", { exact: true }).fill(host);
  assert.equal(await presentSwitch(page).getAttribute("aria-checked"), "false");
}
async function save(page: Page): Promise<OperationRule[]> {
  const response = page.waitForResponse(r => r.url().endsWith("/api/security/operation-rules") && r.request().method() === "PUT");
  await card(page).locator(".op-save").getByRole("button", { name: "保存", exact: true }).click();
  const r = await response;
  assert.equal(r.status(), 200);
  const data = await r.json() as { rules: OperationRule[] };
  await card(page).locator(".op-save").waitFor({ state: "detached" });
  return data.rules;
}
async function checkOverflow(page: Page, label: string) {
  const issues = await overflowIssues(page);
  console.log(overflowReport(label, issues));
  assert.equal(issues.length, 0, label);
}
try {
  await vite.listen();
  browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  page.on("pageerror", e => pageErrors.push(e.message));
  const url = `${vite.resolvedUrls!.local[0]}#/settings?card=operation-rules`;
  await page.goto(url);
  await card(page).locator(".op").waitFor();
  await addHttp(page, f.site);
  await presentSwitch(page).click();
  let rules = await save(page);
  assert.deepEqual(rules.map(r => r.id), [skillRule.id, rules[1]!.id]);
  assert.equal(rules[1]!.whenPresent, "ask");
  assert.equal(currentRules(f.app)[0]!.scope?.skill, skill);
  const pending = await gate();
  assert.equal(pending.decision, "pending");
  assert.ok(pending.askId);
  const ask = one<{ context: string }>(f.app.db, "select context from asks where id=?", pending.askId);
  assert.equal(JSON.parse(ask!.context).ruleId, rules[1]!.id);
  console.log("PASS 先批准技能 → 页面末尾新增 HTTP 要批准 → 勾在场也要问 → 保存 → 在场回放 pending + askId");

  await page.reload();
  await last(page).locator(".op-main").click();
  assert.equal(await presentSwitch(page).getAttribute("aria-checked"), "true");
  assert.equal(await card(page).locator(".op-save").count(), 0);
  await last(page).getByRole("radio", { name: "命令", exact: true }).click();
  assert.equal(await presentSwitch(page).count(), 0);
  await last(page).getByRole("radio", { name: "HTTP", exact: true }).click();
  await last(page).getByRole("radio", { name: "放行", exact: true }).click();
  assert.equal(await presentSwitch(page).count(), 0);
  await last(page).getByRole("radio", { name: "要批准", exact: true }).click();
  assert.equal(await presentSwitch(page).getAttribute("aria-checked"), "true");
  assert.equal(await last(page).getByLabel("主机", { exact: true }).inputValue(), f.site);
  console.log("PASS 重新加载、切换匹配类型和处理方式均保留开关；原规则保持未修改状态");

  await presentSwitch(page).focus();
  await presentSwitch(page).press("Space");
  rules = await save(page);
  assert.equal(rules[1]!.whenPresent, "default");
  assert.equal((await gate()).decision, "allow");
  await page.reload();
  await last(page).locator(".op-main").click();
  assert.equal(await presentSwitch(page).getAttribute("aria-checked"), "false");
  console.log("PASS 键盘关闭并保存 default，重新加载为关闭，在场回放恢复放行");

  await last(page).getByRole("radio", { name: "拒绝", exact: true }).click();
  await save(page);
  assert.equal((await gate()).decision, "deny");
  assert.equal(currentRules(f.app)[0]!.id, skillRule.id);
  console.log("PASS 从页面保存列表末尾拒绝规则，在场技能回放 deny，原规则顺序保留");

  if (process.env.OMEM_DEMO_URL) {
    const out = join(process.env.OMEM_ARTIFACTS ?? "screens", "T7");
    mkdirSync(out, { recursive: true });
    for (const width of [1440, 390]) {
      const demo = await browser.newPage({ viewport: { width, height: width < 600 ? 844 : 900 }, reducedMotion: "reduce" });
      demo.on("pageerror", e => pageErrors.push(e.message));
      await demo.goto(`${process.env.OMEM_DEMO_URL}/#/settings?card=operation-rules`);
      await card(demo).locator(".op").first().waitFor();
      await addHttp(demo, "api.example.com");
      await presentSwitch(demo).click();
      await presentSwitch(demo).scrollIntoViewIfNeeded();
      await checkOverflow(demo, `[${width}] 新增 HTTP 在场审批`);
      await demo.screenshot({ path: join(out, `${width}-HTTP在场审批-保存前.png`) });
      await presentSwitch(demo).hover();
      await checkOverflow(demo, `[${width}] 开关悬停`);
      await demo.screenshot({ path: join(out, `${width}-HTTP在场审批-悬停.png`) });
      await save(demo);
      assert.equal(await presentSwitch(demo).getAttribute("aria-checked"), "true");
      await presentSwitch(demo).scrollIntoViewIfNeeded();
      await checkOverflow(demo, `[${width}] 保存后`);
      await demo.screenshot({ path: join(out, `${width}-HTTP在场审批-保存后.png`) });
      await demo.close();
    }
    console.log("PASS 演示数据 1440/390 保存前、悬停、保存后截图及溢出检查");
  }
  assert.deepEqual(pageErrors, []);
  console.log("PASS 页面脚本错误 0");
} finally {
  await browser?.close();
  await vite.close();
  await server.close();
  f.app.db.close();
}
