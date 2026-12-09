import { createServer, type Server } from "node:http";
import type { BrowserContext } from "playwright";
import type { BrowserCommand } from "vitest/node";

// 「选择」页「走查」分段的 e2e：真实扩展在测试页上真的采快照，omem 换成一个假服务（只回答 /api/me、/api/spaces、
// POST /api/uidesign/walk、POST /api/uidesign/findings/status），带快照的那次从采集结果里挑“申请退款”标题出一条问题，
// 选择器是页面上真的。流程：切到「走查」→ 走查这一页 → 摘要和清单 → 点那条，页面上框出标题（框的位置对得上元素）
// → 忽略（写理由）→ 进“已忽略” → 刷新页面，提示页面变了。

export interface WalkScenarioResult {
  /** 先问（不带快照）再交快照：两次请求 */
  requests: Array<{ url: string; hasProbe: boolean }>;
  /** 交上来的快照里有没有标题那个元素、文字遮盖后还在不在 */
  probeHasTitle: boolean;
  summary: string;
  items: number;
  /** 页面上框的位置和标题元素的位置差多少像素（框比元素各边外扩 3px） */
  markOffset: number;
  markText: string;
  ignoreBody: unknown;
  ignoredTab: string;
  staleAfterReload: boolean;
}

type CommandContext = { context: BrowserContext };

const listen = async (server: Server) => {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
};

type Node = { id: string; sel: string; tag: string; text?: string; children: Node[] };
function find(root: Node, test: (n: Node) => boolean): Node | null {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (test(n)) return n;
    stack.push(...n.children);
  }
  return null;
}

const runWalkScenario: BrowserCommand<[string], WalkScenarioResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as CommandContext;
  const requests: WalkScenarioResult["requests"] = [];
  let probeHasTitle = false;
  let ignoreBody: unknown = null;
  const omem = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const send = (value: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      const space = { id: "project-a", name: "项目 A" };
      if (path === "/api/me") return send({ id: "owner", name: "小王", writes: null });
      if (path === "/api/spaces") return send([space]);
      if (path === "/api/demos") return send({ current: null, recent: [] });
      if (path === "/api/uidesign/findings/status") {
        ignoreBody = body;
        return send({ results: body.updates.map((u: { id: string; status: string }) => ({ id: u.id, status: u.status })) });
      }
      if (path !== "/api/uidesign/walk") return send({ error: "没有这个接口" }, 404);
      requests.push({ url: body.url, hasProbe: typeof body.probe === "string" });
      if (!body.probe) return send({ state: "ready", space, spec: "example-shop", scene: null, target: body.url, collect: { components: [] } });
      const collected = JSON.parse(body.probe) as { url: string; root: Node };
      const title = find(collected.root, (n) => n.text === "申请退款");
      probeHasTitle = !!title;
      const findings = title ? [{ id: "ufd-1", check: "uck-1", kind: "page", rule: "font-scale", layer: "rule", level: "error", status: "open", sel: title.sel, tag: title.tag, text: title.text, expected: "字号 16 / 20 / 24", actual: "字号 18px", fix: "改成 20px" }] : [];
      return send({ state: "done", space, spec: "example-shop", scene: null, target: body.url, url: collected.url, nodes: 12, probe: "prb-e2e", page: { id: "uck-1", outcome: "errors", summary: { error: findings.length, warn: 0, design: 0, ignored: 0, nodes: 12 } }, findings });
    });
  });
  const omemUrl = await listen(omem);
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;
  const side = await context.newPage();
  const page = await context.newPage();
  try {
    await side.setViewportSize({ width: 320, height: 760 });
    await side.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await side.evaluate((url) => chrome.storage.local.set({
      "omem.connections": [{ id: "c-walk", name: "本机", kind: "local", url, token: "om_test", createdAt: 1 }],
      "omem.connection.active": "c-walk",
      "omem.sidepanel.view": "pick",
      "omem.here.settings": { allowAll: true }
    }), omemUrl);
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.goto(`${origin}/e2e/pick-fixture.html`);
    await page.bringToFront();
    await page.waitForTimeout(300);
    await side.bringToFront();
    await side.reload();
    await side.locator(".omem-dot.is-ok").waitFor({ timeout: 10_000 });
    await side.getByTestId("pick-segment").getByText("走查").click();
    await side.getByTestId("walk-start").click();
    await side.getByTestId("walk-summary").waitFor({ timeout: 20_000 });
    const summary = ((await side.getByTestId("walk-summary").textContent()) ?? "").replace(/\s+/g, " ").trim();
    const items = await side.getByTestId("walk-item").count();

    // 点那一条：页面上框出标题
    await side.getByTestId("walk-item-select").first().click();
    const box = page.locator("omem-walk-marks .box");
    await box.waitFor({ state: "attached", timeout: 10_000 });
    const [mark, element] = await Promise.all([box.boundingBox(), page.locator(".card h2").boundingBox()]);
    const markOffset = mark && element ? Math.max(Math.abs(mark.x + 3 - element.x), Math.abs(mark.y + 3 - element.y), Math.abs(mark.width - 6 - element.width)) : 999;
    const markText = ((await page.locator("omem-walk-marks .callout").textContent()) ?? "").trim();

    // 忽略：写理由，提交后进“已忽略”
    await side.getByTestId("walk-ignore").click();
    await side.getByTestId("walk-ignore-note").fill("标题沿用旧版字号");
    await side.getByTestId("walk-ignore-submit").click();
    await side.getByText("已忽略 1").waitFor({ timeout: 10_000 });
    await side.getByText("已忽略 1").click();
    const ignoredTab = ((await side.getByTestId("walk-item").first().textContent()) ?? "").replace(/\s+/g, " ").trim();

    // 刷新页面：结果留着，提示页面变了
    await page.reload();
    await page.waitForTimeout(500);
    await side.bringToFront();
    const staleAfterReload = await side.getByTestId("walk-stale").waitFor({ timeout: 10_000 }).then(() => true, () => false);
    return { requests, probeHasTitle, summary, items, markOffset, markText, ignoreBody, ignoredTab, staleAfterReload };
  } finally {
    await page.close();
    await side.close();
    omem.close();
  }
};

export const walkBrowserCommands = { runWalkScenario };
