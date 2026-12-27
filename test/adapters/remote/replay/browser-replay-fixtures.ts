import { importRecording, importSchema } from "../../../../src/adapters/remote/import.ts";
import type { BrowserSteps } from "../../../../src/adapters/remote/browser/browser-steps.ts";
import { testApp } from "../../../helpers.ts";

const site = "shop.example.test";

export async function replayFixture() {
  const app = await testApp();
  const recording = await importRecording(app, "owner", importSchema.parse({
    startUrl: `https://${site}/orders`, startedAt: 100,
    steps: [
      { at: 200, tab: 7, kind: "action", action: { kind: "input", label: "订单号", role: "textbox", selector: "#order", value: "8812" } },
      { at: 500, tab: 7, kind: "action", action: { kind: "click", label: "保存", role: "button", selector: "#save" } },
      { at: 900, tab: 7, kind: "action", action: { kind: "input", label: "登录输入", selector: "#login", value: "never-keep-this", protected: true } },
    ],
    network: [
      { at: 300, tab: 7, method: "GET", url: `https://${site}/list`, type: "Fetch", durationMs: 100, responseBody: '{"data":{"id":8812}}' },
      { at: 600, tab: 7, method: "POST", url: `https://${site}/orders/8812/save`, type: "Fetch", requestBody: '{"id":8812}', status: 201 },
      { at: 1200, tab: 7, method: "DELETE", url: `https://${site}/sessions/1234`, type: "Fetch" },
    ],
    organize: false,
  }));
  return { app, recording, data: replaySteps(recording.id), site };
}

// 只检查步骤格式的用例各自拿一份新对象，不用建库和导入录制。
export function replaySteps(recording = "recExample"): BrowserSteps {
  return {
    site, recording, inputs: [{ name: "order", label: "订单号", example: "8812", required: true }],
    steps: [
      { id: "edit", sourceStep: 1, action: "fill", locator: { role: "textbox", name: "订单号", css: "#order" }, value: "{{order}}" },
      { id: "save", sourceStep: 2, action: "click", locator: { role: "button", name: "保存", css: "#save" }, expect: { request: { method: "POST", urlPattern: "^https://shop\\.example\\.test/orders/[^/]+/save$", status: 201 } } },
    ],
    writes: [{ method: "POST", host: site, pathRegex: "^/orders/[^/]+/save$" }],
  };
}
