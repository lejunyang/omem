import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { RecordScenarioResult } from "./record-browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runRecordScenario: (origin: string) => Promise<RecordScenarioResult>;
    runLongRecording: (origin: string) => Promise<void>;
  }
}

test("录制：记下填写、点击、标记和换页，密码和验证码不记值，请求里的令牌遮掉，侧栏能删步骤", { timeout: 90_000 }, async () => {
  const result = await commands.runRecordScenario(window.location.origin);
  expect(result.started).toBe(true);
  expect(result.badge).toBe("REC");
  expect(result.badgeAfterStop).toBe("");
  expect(result.steps.map((s) => s.action)).toEqual(["input", "input", "input", "click", "mark", "click", "navigate"]);
  const [merchant, password, sms, grant, mark, link, page] = result.steps;
  expect(merchant).toMatchObject({ label: "商户号", value: "B-1001", protected: false });
  expect(password).toMatchObject({ label: "操作密码", value: null, protected: true });
  expect(sms).toMatchObject({ label: "短信验证码", value: null, protected: true });
  expect(grant).toMatchObject({ label: "开通退款", screenshot: true });
  expect(mark.kind).toBe("mark");
  expect(link.label).toBe("查看商户详情");
  expect(page.url).toMatch(/record-fixture\.html\?step=2$/);
  expect(result.images).toBeGreaterThanOrEqual(1);
  // 不用调试器：webRequest 记下的 POST，地址和请求体里的令牌、密码换成占位
  expect(result.grant).toMatchObject({ method: "POST", type: "XHR" });
  expect(result.grant?.url).toContain("access_token=%5BREDACTED%5D&from=record");
  expect(JSON.parse(result.grant?.requestBody ?? "{}")).toEqual({ merchant: "B-1001", password: "[REDACTED]" });
  expect(result.leaked).toBe(false);
  expect(result.sideSteps).toBe(7);
  expect(result.sideStepsAfterDelete).toBe(6);
  expect(result.removedStepAndImage).toBe(true);
});

test("长录制提醒、分段预览、失败后接着录、换账号、重试和记进演示", { timeout: 90_000 }, async () => {
  await commands.runLongRecording(window.location.origin);
});

declare module "vitest/browser" {
  interface BrowserCommands {
    runRecordBodiesScenario: () => Promise<import("./record-body-browser-commands.ts").BodyScenarioResult>;
  }
}

test("不开 DevTools 录 fetch/XHR 正文，跳过 SSE、大正文截断；开关、换页、新标签页、worker 恢复和 Mock 正确", { timeout: 90_000 }, async () => {
  const result = await commands.runRecordBodiesScenario();
  // 已授权的页面即使不录制也为诊断读取一次 JSON。停止录制后不应多出第二次 clone。
  expect(result.beforeClones).toBe(1);
  expect(result.afterStopClones).toBe(1);
  expect(result.keptLateHar).toBe(false);
  expect(result.attachedTabs).toBe(0);
  expect(result.fetchInitiator).toBe(true);
  expect(result.xhrInitiator).toBe(true);
  for (const record of [result.json, result.xhr]) {
    expect(record.source).toBe("hook");
    expect(JSON.parse(record.responseBody!)).toMatchObject({ amount: 300, token: "[REDACTED]" });
  }
  expect(result.sse.responseBody).toBeUndefined();
  expect(result.large.responseBodyTruncated).toBe(true);
  expect(result.large.responseBody!.length).toBeLessThanOrEqual(32 * 1024);
  expect(result.large.responseBody).not.toContain("fixture-secret");
  expect(result.originalLargeLength).toBeGreaterThan(1024 * 1024);
  for (const body of [result.navigationBody, result.navigationBootstrapBody, result.navigationBootstrapXhrBody, result.childBootstrapBody, result.childBootstrapXhrBody, result.childBody, result.resumeBody, result.workerBody]) {
    expect(JSON.parse(body)).toMatchObject({ amount: 300, token: "[REDACTED]" });
  }
  expect(result.workerRestarted).toBe(true);
  expect(JSON.parse(result.mockedFetch)).toEqual({ amount: 900, token: "mock-secret" });
  expect(result.mockedXhr).toBe(result.mockedFetch);
  for (const record of result.mocked) {
    expect(record.responseMocked).toBe(true);
    expect(JSON.parse(record.responseBody!)).toEqual({ amount: 900, token: "[REDACTED]" });
  }
  expect(result.bodies).toBe(13);
});
