import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { MockHistoryScenario } from "./mock-history-browser-commands.ts";

declare module "vitest/browser" {
  interface BrowserCommands {
    runMockHistoryScenario(): Promise<MockHistoryScenario>;
  }
}

test("Mock「和助手说」：对话从 omem 读，带上这台浏览器，离线显示缓存，换一个资料目录也能接着看", { timeout: 150_000 }, async () => {
  const r = await commands.runMockHistoryScenario();
  // 发起对话的请求里带着这台浏览器在通道里登记的 id；助手的回答从 omem 读回来
  expect(r.sentBrowser).toBe("browser-e2e-a");
  expect(r.firstReply).toContain("收到：退款列表返回 3 条");
  // omem 不认这台浏览器：照常发问，对话里不显眼地说一句
  expect(r.ignoredBrowser).toBe("browser-e2e-a");
  expect(r.ignoredNote).toBe("助手这次用不了这台浏览器：浏览器未连接或不属于当前用户，已忽略");
  // 接口读不了：显示上次的记录并标离线
  expect(r.offlineNote).toBe("离线，显示的是上次的记录");
  expect(r.offlineTexts).toEqual(expect.arrayContaining(["退款列表返回 3 条", "再加一条失败的"]));
  // 干净的资料目录（没有通道登记）：看得到之前的对话，发问不带浏览器
  expect(r.otherProfileTexts).toEqual(expect.arrayContaining([
    "退款列表返回 3 条", "收到：退款列表返回 3 条。这一轮先不改集。", "再加一条失败的", "收到：再加一条失败的。这一轮先不改集。"
  ]));
  expect(r.otherProfileSentBrowser).toBe(false);
  // 新对话：带 fresh，重开以后只剩新的那一段
  expect(r.freshSent).toBe(true);
  expect(r.afterFreshTexts).toEqual(["换一件事：账号没有退款权限", "收到：换一件事：账号没有退款权限。这一轮先不改集。"]);
});
