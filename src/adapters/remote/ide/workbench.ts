import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";

export const IDE_BASE = "/ide";
/**
 * A plain http:// address other than localhost (the server's LAN IP) is not a secure context: the
 * browser has no `crypto.subtle`, which VS Code uses to decrypt the vsda module it signs its connection
 * with, so the page opened and then said “Unauthorized client refused”. On such a page a script
 * (PLAIN_SCRIPT, put right after the page's configuration) leaves VS Code's own decryption out (an
 * empty `serverLicense`, the key it decrypts with) and fetches the module from VSDA_ROUTE, decrypted here.
 */
export const PLAIN_SCRIPT = "/__omem/plain-context.js";
export const VSDA_ROUTE = "/__omem/vsda.wasm";
const plainVsda = new Map<string, Buffer>();

/** A local path as the web client's `folder` query takes it: forward slashes, `/c:/…` for a Windows drive. */
export function ideFolder(path: string) {
  const p = path.replace(/\\/g, "/");
  return /^[a-zA-Z]:/.test(p) ? `/${p[0].toLowerCase()}${p.slice(1)}` : p;
}

/** The local path in a workbench URL's `folder` query (ideFolder's form back), or null. */
export function folderOfIdeUrl(url: string) {
  const q = url.indexOf("?");
  const folder = q < 0 ? null : new URLSearchParams(url.slice(q + 1)).get("folder");
  if (!folder) return null;
  return /^\/[a-zA-Z]:/.test(folder) ? folder.slice(1) : folder;
}

/**
 * The workbench page with workspace trust turned off: VS Code then treats the folder as trusted
 * without asking. Only for a coding delegation's own folder (its worktree or where it was applied):
 * the trust VS Code remembers lives in the browser and goes by path, so every new worktree asked again.
 */
export function trustWorkbench(html: string) {
  return html.replace(/(&quot;|")enableWorkspaceTrust\1:true/, "$1enableWorkspaceTrust$1:false");
}

/** The workbench page with PLAIN_SCRIPT after its base-URL meta (both metas exist when it runs, before the workbench reads them). */
export function withPlainContext(html: string) {
  const tag = `<script src="${IDE_BASE}${PLAIN_SCRIPT}"></script>`;
  for (const id of ["vscode-workbench-web-base-url", "vscode-workbench-web-configuration"]) {
    const meta = new RegExp(`<meta id="${id}"[^>]*>`);
    if (meta.test(html)) return html.replace(meta, (m) => m + tag);
  }
  return html;
}

/** Runs in the browser; does nothing in a secure context (https, localhost), where VS Code decrypts by itself. */
export function plainContextScript() {
  return `(() => {
  if (window.isSecureContext) return;
  const config = document.getElementById("vscode-workbench-web-configuration");
  const base = document.getElementById("vscode-workbench-web-base-url")?.getAttribute("data-settings") ?? "";
  const commit = /stable-([0-9a-f]{40})/.exec(base)?.[1];
  if (!config || !commit) return;
  try {
    const settings = JSON.parse(config.getAttribute("data-settings"));
    settings.productConfiguration = Object.assign({}, settings.productConfiguration, { serverLicense: [] });
    config.setAttribute("data-settings", JSON.stringify(settings));
  } catch (e) {
    console.warn("[omem] http 地址下没能调整网页版 VS Code 的配置", e);
    return;
  }
  const plain = ${JSON.stringify(IDE_BASE + VSDA_ROUTE)} + "?commit=" + commit;
  const original = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url;
    if (typeof url === "string" && /\\/node_modules(?:\\.asar)?\\/vsda\\/rust\\/web\\/vsda_bg\\.wasm(?:[?#]|$)/.test(url))
      return original.call(this, plain, { cache: "no-store", credentials: "same-origin" });
    return original.apply(this, arguments);
  };
})();
`;
}

/**
 * vsda's WebAssembly as VS Code decrypts it in the browser (AES-256-CBC, keys and IVs taken in turn
 * from the build's `serverLicense`), for a page without `crypto.subtle`.
 */
export function decryptVsda(serverDir: string) {
  const product = JSON.parse(readFileSync(join(serverDir, "product.json"), "utf8")) as { serverLicense?: string[] };
  const key = Buffer.from((product.serverLicense ?? []).join("\n"), "utf8");
  let data = readFileSync(join(serverDir, "node_modules", "vsda", "rust", "web", "vsda_bg.wasm"));
  const KEY = 32, IV = 16;
  for (let n = 0; n + KEY + IV < key.length; n += KEY + IV) {
    const d = createDecipheriv("aes-256-cbc", key.subarray(n + IV, n + IV + KEY), key.subarray(n, n + IV));
    data = Buffer.concat([d.update(data), d.final()]);
  }
  if (data.subarray(0, 4).toString("hex") !== "0061736d") throw new Error("解密后不是 WebAssembly");
  return data;
}

export function serveVsda(app: App, req: IncomingMessage, res: import("node:http").ServerResponse) {
  const commit = new URLSearchParams((req.url ?? "").split("?")[1] ?? "").get("commit") ?? "";
  if (!/^[0-9a-f]{40}$/.test(commit)) return deny(res, 400, "commit 不对");
  let body = plainVsda.get(commit);
  if (!body) {
    try {
      body = decryptVsda(join(app.home, "ide", "cli", "serve-web", commit));
    } catch (e) {
      return deny(res, 404, `没有这个版本的 vsda：${(e as Error).message}`);
    }
    plainVsda.set(commit, body);
  }
  res.writeHead(200, { "content-type": "application/wasm", "content-length": String(body.length), "cache-control": "no-store" });
  res.end(body);
}

export const deny = (res: { writeHead: (s: number, h: Record<string, string>) => void; end: (b: string) => void }, status: number, text: string) => {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
};
