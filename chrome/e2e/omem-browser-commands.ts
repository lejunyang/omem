import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { ACTIVE_CONNECTION_STORAGE_KEY, CONNECTIONS_STORAGE_KEY } from "../src/shared/connections";
import { connectViaAdmin } from "./admin-browser-commands";
import { clearPickRecords } from "./pick-browser-commands";
import type { ClipRequest } from "../src/shared/omem-client.ts";

// 侧边栏「选择」页 → omem：起一个真实的 omem（仓库源码，临时数据目录），在扩展管理页连接它（真实确认页点「允许」），
// 记一条元素，存为材料、再问 omem，回到 omem 的接口核对内容。需要先构建 omem 的网页（web/dist）。

export interface OmemSendScenarioResult {
  connected: boolean;
  userName: string;
  sourceText: string;
  sourceTitle: string;
  imageSourceKind: string;
  askText: string;
  conversationLink: boolean;
  sentClips: ClipRequest[];
  sourcePageUrl: string;
  sourcePageReachable: boolean;
}

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

/** agentEnv：加给假 ACP 的环境变量（例如 FAKE_MOCK_PROPOSE：让这一轮从运行里交一份 Mock 提议） */
export async function startOmem(agentEnv: Record<string, string> = {}): Promise<{ url: string; stop: () => void; child: ChildProcess; home: string }> {
  const home = mkdtempSync(join(tmpdir(), "omem-chrome-e2e-"));
  // 就算定时任务或对话被测试唤醒，也只允许启动仓库里的假 ACP。
  writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "fake", profiles: [
    { id: "fake", transport: "acp", command: process.execPath, args: [join(repoRoot, "test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo" } },
  ] }, sessions: { background: { enabled: false } } }));
  const port = await freePort();
  // 提问走真实的 omem 接口，执行后端固定为测试 ACP，不发现或启动本机的 Agent。
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fixture", profiles: [{ id: "fixture", transport: "acp", command: process.execPath,
      args: [join(repoRoot, "test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo", ...agentEnv } }] },
    sessions: { mergeMs: 0 }
  }));
  const child = spawn(process.execPath, [join(repoRoot, "src/cli.ts"), "serve", "--port", String(port)], {
    cwd: repoRoot,
    env: { ...process.env, OMEM_HOME: home, OMEM_PORT: String(port) },
    stdio: "ignore"
  });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`omem 启动失败（退出码 ${child.exitCode}）`);
    const ok = await fetch(`${url}/api/me`).then((r) => r.ok, () => false);
    if (ok) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return {
    url,
    child,
    home,
    stop: () => {
      child.kill();
      // Windows 上 omem 进程退出后数据库文件可能还被占着一会儿：删不掉就留给系统清临时目录，不能让定时器里的异常打断整轮 e2e
      setTimeout(() => {
        try {
          rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
        } catch {
          // 留着
        }
      }, 1000);
    }
  };
}

async function waitRecords(ext: Page, expected: number): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const count = await ext.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const request = indexedDB.open("omem-pick");
          request.onsuccess = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains("records")) {
              db.close();
              return resolve(0);
            }
            const c = db.transaction("records").objectStore("records").count();
            c.onsuccess = () => {
              db.close();
              resolve(c.result);
            };
          };
          request.onerror = () => resolve(0);
        })
    );
    if (count >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("记下的内容没有写进去");
}

/**
 * 打开侧边栏、清空记下的内容；在管理页添加本机连接，确认页点「允许」（连接的管理在管理页，侧边栏只切换），
 * 回到侧边栏等它连上；返回侧边栏里显示的用户名。
 */
export async function connectSidepanel(context: BrowserContext, side: Page, extensionId: string, url: string): Promise<string> {
  await side.setViewportSize({ width: 420, height: 900 });
  await side.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await clearPickRecords(side);
  // 同一次运行里的几个用例共用一个扩展 profile：先删掉上一个用例连过的 omem（它已经停了）。
  // 上次停的页也清掉：前面的用例可能让侧边栏停在别的页，这里的步骤都在「选择」页
  await side.evaluate((keys) => chrome.storage.local.remove(keys), [CONNECTIONS_STORAGE_KEY, ACTIVE_CONNECTION_STORAGE_KEY, "omem.sidepanel.view"]);
  const admin = await context.newPage();
  await admin.setViewportSize({ width: 1440, height: 900 });
  try {
    await connectViaAdmin(context, admin, extensionId, url);
    await admin.screenshot({ path: "e2e/__screenshots__/omem-connections.png" });
  } finally {
    await admin.close();
  }
  await side.bringToFront();
  await side.reload();
  await side.locator(".omem-dot.is-ok").waitFor({ timeout: 15_000 });
  return (await side.locator(".omem-chip small").textContent()) ?? "";
}

/** 在测试页上用「元素」选中 #submit 记下一条（记下的内容有 expected 条为止）。 */
async function pickSubmit(side: Page, page: Page, origin: string, expected: number, query = ""): Promise<void> {
  const fixture = `${origin}/e2e/pick-fixture.html${query}`;
  await page.goto(fixture);
  const tabId = await side.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id ?? -1, fixture);
  await side.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId: id }), tabId);
  await page.bringToFront();
  await page.click("#submit");
  await page.keyboard.press("Enter");
  await waitRecords(side, expected);
  await page.waitForTimeout(500);
  await page.keyboard.press("Escape");
}

const runOmemSendScenario: BrowserCommand<[string], OmemSendScenarioResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as { context: BrowserContext };
  const omem = await startOmem();
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;
  const side = await context.newPage();
  const page = await context.newPage();
  const sentClips: ClipRequest[] = [];
  try {
    // 1. 连接：管理页添加本机连接，确认页点「允许」，再回到侧边栏。
    const userName = await connectSidepanel(context, side, extensionId, omem.url);
    await side.route(`${omem.url}/api/clips`, async (route) => {
      sentClips.push(route.request().postDataJSON() as ClipRequest);
      await route.continue();
    });

    // 2. 在页面上记一条元素
    await pickSubmit(side, page, origin, 1, "?token=fixture-token&order=42#/details?secret=fixture-route");

    // 3. 写描述、引用，存为材料
    await side.bringToFront();
    await side.locator(".record-card").first().waitFor();
    await side.getByTestId("pick-composer").click();
    await side.keyboard.type("退款按钮的埋点要核对 ");
    await side.locator(".record-cite").first().click();
    await side.getByTestId("pick-save-source").click();
    await side.locator(".send-result.is-done").waitFor({ timeout: 20_000 });
    const sourceLink = (await side.locator(".send-result a").getAttribute("href")) ?? "";
    const sourceId = decodeURIComponent(sourceLink.split("/sources/")[1] ?? "");
    const source = (await (await fetch(`${omem.url}/api/sources/${encodeURIComponent(sourceId)}`)).json()) as {
      source?: { title: string; meta?: { pageUrl?: string } }; title?: string; text?: string; lines?: string[]
    };
    const sourcePageUrl = source.source?.meta?.pageUrl ?? "";
    const sourcePageReachable = !!sourcePageUrl && (await fetch(sourcePageUrl)).ok;
    const sourceText = source.text ?? (source.lines ?? []).join("\n");
    const imageId = /src:([\w-]+)/.exec(sourceText)?.[1] ?? "";
    const image = (await (await fetch(`${omem.url}/api/sources/${encodeURIComponent(imageId)}`)).json()) as { source?: { kind: string }; kind?: string };

    // 4. 再问 omem（新对话）
    await side.getByTestId("pick-ask").click();
    await side.locator(".send-result.is-done").waitFor({ timeout: 20_000 });
    const askLink = (await side.locator(".send-result a").first().getAttribute("href")) ?? "";
    const conversationId = decodeURIComponent(askLink.split("/ask/")[1] ?? "");
    await side.getByTestId("conversation-sheet").getByTestId("conversation-user").waitFor();
    await side.screenshot({ path: "e2e/__screenshots__/omem-send-done.png" });
    const conversation = (await (await fetch(`${omem.url}/api/conversations/${encodeURIComponent(conversationId)}`)).json()) as { messages: Array<{ role: string; text: string }> };
    return {
      connected: true,
      userName,
      sourceText,
      sourceTitle: source.source?.title ?? source.title ?? "",
      imageSourceKind: image.source?.kind ?? image.kind ?? "",
      askText: conversation.messages.find((message) => message.role === "user")?.text ?? "",
      conversationLink: askLink.includes(`${omem.url}/#/ask/`),
      sentClips, sourcePageUrl, sourcePageReachable
    };
  } catch (error) {
    // 失败时留一张侧栏截图，并带上发送结果的文字，方便看是连接、截图还是发送出了问题。
    await side.screenshot({ path: "e2e/__screenshots__/omem-send-failure.png" }).catch(() => undefined);
    const shown = await side.locator(".send-result, .send-hint, .form-error").allTextContents().catch(() => []);
    throw new Error(`${(error as Error).message}
侧栏：${shown.join(" | ")}`);
  } finally {
    await page.close();
    await side.close();
    omem.stop();
  }
};

export interface OmemDemoScenarioResult {
  bannerGoal: string;
  pickButtons: string[];
  pickNote: string;
  pickMessage: string;
  elapsed: string;
  stopChoices: string[];
  ended: string;
  organizeMessage: string;
  currentAfterStop: unknown;
}

/**
 * 演示：侧边栏顶部开始一次演示 → 横幅出现 →「选择」页只剩「记进演示」→ 记进去的内容是演示对话里的一条消息（不起一轮）
 * → 结束演示选「整理成技能」→ 对话里多一条整理的消息，演示不再进行。
 */
const runOmemDemoScenario: BrowserCommand<[string], OmemDemoScenarioResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as { context: BrowserContext };
  const omem = await startOmem();
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;
  const side = await context.newPage();
  const page = await context.newPage();
  try {
    await connectSidepanel(context, side, extensionId, omem.url);
    await side.getByTestId("demo-open").click();
    await side.getByTestId("demo-goal").fill("退款按钮点了没反应时怎么查");
    await side.screenshot({ path: "e2e/__screenshots__/demo-start.png" });
    await side.getByTestId("demo-start").click();
    await side.locator(".demo-bar.is-live").waitFor({ timeout: 15_000 });
    const bannerGoal = (await side.locator(".demo-goal").textContent()) ?? "";

    await pickSubmit(side, page, origin, 1);
    await side.bringToFront();
    await side.locator(".record-card").first().waitFor();
    await side.getByTestId("pick-composer").click();
    await side.keyboard.type("就是这个按钮，点了没有请求 ");
    await side.locator(".record-cite").first().click();
    const pickButtons = (await side.locator("footer.composer .composer-actions .ui-btn.is-primary").allTextContents()).map((t) => t.trim());
    await side.getByTestId("pick-demo").click();
    await side.locator(".send-result.is-done").waitFor({ timeout: 20_000 });
    const pickNote = (await side.locator(".send-result.is-done span").first().textContent()) ?? "";
    await side.screenshot({ path: "e2e/__screenshots__/demo-live.png" });

    const listed = (await (await fetch(`${omem.url}/api/demos`)).json()) as { current: { id: string } | null };
    const demoId = listed.current?.id ?? "";
    const messages = async () =>
      ((await (await fetch(`${omem.url}/api/conversations/${encodeURIComponent(demoId)}`)).json()) as { messages: Array<{ role: string; text: string }> }).messages;
    const pickMessage = (await messages()).find((m) => m.text.startsWith("我指给你看"))?.text ?? "";

    // 计时在走（每秒更新）
    await side.waitForTimeout(2200);
    const elapsed = (await side.getByTestId("demo-elapsed").textContent()) ?? "";
    await side.getByTestId("demo-stop").click();
    const stopChoices = (await side.locator(".demo-actions button[data-testid^='demo-stop-']").allTextContents()).map((t) => t.trim());
    await side.screenshot({ path: "e2e/__screenshots__/demo-stop.png" });
    await side.getByTestId("demo-stop-skill").click();
    await side.getByTestId("demo-ended").waitFor({ timeout: 20_000 });
    const ended = ((await side.getByTestId("demo-ended").textContent()) ?? "").split(/\s+/).join(" ").trim();
    const organizeMessage = (await messages()).find((m) => m.text.startsWith("我演示完了"))?.text ?? "";
    const after = (await (await fetch(`${omem.url}/api/demos`)).json()) as { current: unknown };
    return { bannerGoal, pickButtons, pickNote, pickMessage, elapsed, stopChoices, ended, organizeMessage, currentAfterStop: after.current };
  } catch (error) {
    await side.screenshot({ path: "e2e/__screenshots__/demo-failure.png" }).catch(() => undefined);
    const shown = await side.locator(".send-result, .send-hint, .demo-bar").allTextContents().catch(() => []);
    throw new Error(`${(error as Error).message}
侧栏：${shown.join(" | ")}`);
  } finally {
    await page.close();
    await side.close();
    omem.stop();
  }
};

export const omemBrowserCommands = { runOmemSendScenario, runOmemDemoScenario };
