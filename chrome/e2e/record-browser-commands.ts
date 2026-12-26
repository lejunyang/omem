import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

// 「录制」的 e2e：真实扩展、真实页面。e2e 的 manifest 带 <all_urls>（scripts/run-e2e.mjs），相当于本人已授权所有网站。
// 走一遍：开始 → 填三个输入框（一个是密码、一个是验证码）→ 点按钮（发一个带令牌的 POST）→ 加标记 → 点链接换页 → 停止，
// 读后台写进 IndexedDB 的步骤和请求，再在侧栏里删掉一步。

export interface RecordScenarioResult {
  started: boolean;
  steps: Array<{ kind: string; action: string; label: string; value: string | null; protected: boolean; screenshot: boolean; url: string }>;
  grant: { method: string; url: string; type: string; status: number | null; requestBody: string; authorization: string } | null;
  images: number;
  leaked: boolean;
  sideSteps: number;
  sideStepsAfterDelete: number;
  removedStepAndImage: boolean;
  badge: string;
  badgeAfterStop: string;
}

type CommandContext = { context: BrowserContext };

export async function extensionPage(context: BrowserContext): Promise<Page> {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const page = await context.newPage();
  await page.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
  return page;
}

/** 读录制库的一个表（读完马上关连接，免得挡住后台）。 */
export function readStore(ext: Page, name: string): Promise<unknown[]> {
  return ext.evaluate(
    (store) =>
      new Promise<unknown[]>((resolve) => {
        const request = indexedDB.open("omem-record");
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(store)) {
            db.close();
            return resolve([]);
          }
          const all = db.transaction(store).objectStore(store).getAll();
          all.onsuccess = () => {
            db.close();
            resolve(all.result as unknown[]);
          };
        };
        request.onerror = () => resolve([]);
      }),
    name
  );
}

const runRecordScenario: BrowserCommand<[string], RecordScenarioResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as CommandContext;
  const ext = await extensionPage(context);
  const page = await context.newPage();
  const side = await context.newPage();
  try {
    const url = `${origin}/e2e/record-fixture.html`;
    await page.goto(url);
    const tabId = await ext.evaluate(async (target) => (await chrome.tabs.query({})).find((tab) => tab.url === target)?.id ?? -1, url);
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" }));
    const started = await ext.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-record:start", goal: "给商户开通退款权限", tabId: id }), tabId);
    const badge = await ext.evaluate(() => chrome.action.getBadgeText({}));

    await page.bringToFront();
    await page.fill("#merchant", "B-1001");
    await page.fill("#password", "hunter2");
    await page.fill("#sms", "Q7X9Z2");
    // 点击时失焦会再次提交最后一个 input，两步可能同毫秒，UUID 顺序不代表操作顺序。
    // 先失焦并等填写落库再点击，保证七步断言有确定的时间次序，保留对步骤内容的全部检查。
    await page.locator("#sms").blur();
    let inputsReady = false;
    for (let i = 0; i < 50; i++) {
      const steps = await readStore(ext, "steps") as Array<{ action: { kind: string } }>;
      if (steps.filter(step => step.action.kind === "input").length === 3) { inputsReady = true; break; }
      await page.waitForTimeout(50);
    }
    if (!inputsReady) throw new Error("三个填写步骤未入库");
    await page.click("#grant");
    await page.waitForFunction(() => document.getElementById("result")?.textContent !== "");
    await page.waitForTimeout(1500);
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:mark", note: "这里看的是可退金额", element: null }));
    await page.bringToFront();
    await page.waitForTimeout(1200);
    await page.click("#next");
    await page.waitForURL(/step=2/);
    await page.waitForTimeout(1800);
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:stop" }));
    const badgeAfterStop = await ext.evaluate(() => chrome.action.getBadgeText({}));

    type Step = { id: string; at: number; kind: string; screenshot?: string; action: { kind: string; label?: string; value?: string | null; protected?: boolean; url?: string } };
    type Req = { method: string; url: string; type: string; status?: number | null; requestBody?: string; requestHeaders?: Record<string, string> };
    const steps = ((await readStore(ext, "steps")) as Step[]).sort((a, b) => a.at - b.at);
    const requests = (await readStore(ext, "requests")) as Req[];
    const images = (await readStore(ext, "images")) as Array<{ key: string }>;
    if (process.env.OMEM_ARTIFACTS) {
      const directory = join(process.env.OMEM_ARTIFACTS, "T3");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "录制步骤样本.json"), JSON.stringify(steps, null, 2));
    }
    const grant = requests.find((r) => r.method === "POST" && r.url.includes("pick-data.json")) ?? null;

    // 从侧栏删掉带截图的点击，核对步骤和图片是否一起清掉。
    await side.goto(ext.url().replace("popup.html", "sidepanel.html"));
    await side.getByTestId("side-tab-record").click();
    await side.locator(".rec-step").first().waitFor();
    const sideSteps = await side.locator(".rec-step").count();
    const clicked = steps.find(step => step.action.label === "开通退款");
    if (!clicked?.screenshot || !images.some(image => image.key === clicked.screenshot)) throw new Error("点击步骤缺少截图");
    const row = side.locator(".rec-step.is-click").filter({ hasText: "开通退款" });
    await row.locator(".rec-step-delete").click();
    await side.getByTestId("ui-dialog-ok").click();
    await row.waitFor({ state: "detached" });
    const sideStepsAfterDelete = await side.locator(".rec-step").count();
    const remainingSteps = await readStore(ext, "steps") as Step[];
    const remainingImages = await readStore(ext, "images") as Array<{ key: string }>;

    return {
      started: Boolean(started?.ok),
      steps: steps.map((s) => ({ kind: s.kind, action: s.action.kind, label: s.action.label ?? "", value: s.action.value ?? null, protected: !!s.action.protected, screenshot: !!s.screenshot, url: s.action.url ?? "" })),
      grant: grant && { method: grant.method, url: grant.url, type: grant.type, status: grant.status ?? null, requestBody: grant.requestBody ?? "", authorization: grant.requestHeaders?.authorization ?? grant.requestHeaders?.Authorization ?? "" },
      images: images.length,
      leaked: /hunter2|Q7X9Z2|abc-secret/.test(JSON.stringify([steps, requests])),
      sideSteps,
      sideStepsAfterDelete,
      removedStepAndImage: !remainingSteps.some(step => step.id === clicked.id) && !remainingImages.some(image => image.key === clicked.screenshot),
      badge,
      badgeAfterStop
    };
  } finally {
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" })).catch(() => undefined);
    await side.close();
    await page.close();
    await ext.close();
  }
};

export const recordBrowserCommands = { runRecordScenario };
