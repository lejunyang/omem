import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";

/** Render the extension's own webview. Supply the same message the extension host would send, using fictional data. */
export async function vscodeChat(page: Page, empty = false) {
  const media = (name: string) => readFileSync(join(import.meta.dirname, "..", "vscode", "media", name), "utf8");
  const html = media("chat.html").replaceAll("{{nonce}}", "example").replace("{{csp}}", "'self'")
    .replace("{{css}}", "/chat.css").replace("{{js}}", "/chat.js");
  const light = `:root {
    --vscode-sideBar-background:#f8f8f8; --vscode-sideBar-foreground:#323232;
    --vscode-descriptionForeground:#626262; --vscode-widget-border:#d5d5d5;
    --vscode-editor-background:#fff; --vscode-input-background:#fff; --vscode-input-border:#c7c7c7;
    --vscode-button-background:#006abc; --vscode-focusBorder:#006abc; --vscode-chat-requestBubbleBackground:#e7eff8;
  }`;
  await page.route("https://editor.invalid/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/chat.css") return route.fulfill({ contentType: "text/css", body: media("chat.css") + "@media(prefers-color-scheme:light){" + light + "}" });
    if (path === "/chat.js") return route.fulfill({ contentType: "text/javascript", body: media("chat.js") });
    return route.fulfill({ contentType: "text/html; charset=utf-8", body: html });
  });
  await page.addInitScript((empty) => {
    const state = {
      type: "state", epoch: 1, id: empty ? "" : "demo", folder: "shop-web", space: "商城前端",
      editor: { file: "src/refund.ts", branch: "feature/refund", selection: "src/refund.ts:12-18" },
      history: [], includeFile: true, messages: empty ? [] : [
        { role: "user", text: "退款金额偶尔少一分，问题出在哪？", context: "选区 src/refund.ts:12-18" },
        { role: "assistant", model: "示例后端 · 标准模型", tools: ["查找退款入口", "阅读取整逻辑"],
          text: "问题在 `refund.ts` 第 15 行。每件商品先四舍五入，再求和，合计就可能和订单实付差一分。\n\n比如两件商品分摊 9.99 元，分别取整后都是 5 元，合计就成了 10 元。\n\n**建议按分计算**，最后一件用总额减去已分摊的金额。\n\n```ts\nconst last = total - allocated;\n```\n\n可以再加一条测试，检查分摊合计和实付是否相等。" },
      ],
      text: empty ? "" : "按这个方案补一组边界测试。",
      items: empty ? [] : [{ kind: "snippet", name: "src/refund.ts:12-18", text: "const last = total - allocated;" }, { kind: "skill", name: "单元测试", description: "补充单元测试" }],
      backend: "示例后端", model: "标准模型",
    };
    Object.assign(window, { acquireVsCodeApi: () => ({ postMessage: (m: { type: string }) => {
      if (m.type === "ready") window.postMessage(state, "*");
      else window.dispatchEvent(new CustomEvent("editor-action", { detail: m }));
    } }) });
  }, empty);
  await page.goto("https://editor.invalid/");
  await page.locator("textarea:enabled").waitFor();
}
