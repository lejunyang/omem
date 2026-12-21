// A stand-in for ai-auto-desktop's `aad` in remote operation tests (src/remote): the commands omem
// runs, answering the way the real ones do. Each call is appended to FAKE_AAD_LOG as a JSON line.
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { WebSocketServer, type WebSocket } from "ws";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const out = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\n");
if (process.env.FAKE_AAD_LOG) appendFileSync(process.env.FAKE_AAD_LOG, JSON.stringify(args) + "\n");
const scratch = () => mkdtempSync(join(tmpdir(), "fake-aad-"));
const after = (flag: string) => args[args.indexOf(flag) + 1];

function workflow(name: string) {
  const path = join(scratch(), `${name}.yaml`);
  writeFileSync(path, `apiVersion: ai-auto-desktop.dev/v1alpha1\nkind: Workflow\nmetadata:\n  name: ${name}\n`);
  return path;
}

/** The viewer and its WebSocket, on loopback with a token, announced as one JSON line. */
function assist() {
  const token = randomBytes(8).toString("hex");
  const fileId = randomBytes(8).toString("hex");
  let holder: WebSocket | undefined;
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.searchParams.get("token") !== token) return void (res.writeHead(403), res.end());
    if (u.pathname.startsWith("/clipboard/") && u.pathname !== "/clipboard/" + fileId) return void (res.writeHead(404), res.end());
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.headers.accept === "application/x-test-stream") { res.write("first frame"); return; }
    res.end(`<title>viewer</title>path=${u.pathname}`);
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname !== "/ws" || u.searchParams.get("token") !== token) return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    wss.handleUpgrade(req, socket, head, ws => {
      ws.send(`ready ${args.join(" ")}`);
      ws.send(Buffer.from([1, 2, 3]));
      holder ??= ws;
      ws.on("close", () => { if (holder === ws) holder = [...wss.clients][0]; });
      ws.on("message", (data, binary) => {
        const msg = binary ? {} : JSON.parse(data.toString());
        if (msg.type === "take") { holder = ws; return; }
        if (msg.type !== "hello" && msg.type !== "keyframe" && ws !== holder) return;
        if (msg.type === "text" && process.env.FAKE_AAD_TARGET_DIR)
          appendFileSync(join(process.env.FAKE_AAD_TARGET_DIR, after("--browser-port") + "-" + after("--page")), msg.text);
        if (msg.type === "clipboard") ws.send(JSON.stringify({ type: "clipboard", fileId }));
        else ws.send(data, { binary });
      });
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const port = (server.address() as { port: number }).port;
    out({ url: `http://127.0.0.1:${port}/?token=${token}`, websocket: `ws://127.0.0.1:${port}/ws?token=${token}`, token, source: args.includes("--desktop") ? "desktop" : "browser" });
  });
}

/** `aad mcp`: JSON-RPC lines in, tool results out. */
function mcp() {
  let recording = "";
  let profileLock: string | null = null;
  const tools: Record<string, (a: any) => unknown> = {
    browser_profiles: (a) => (a.browser === "edge" ? { browser: "edge", profiles: [{ id: "Default", name: "工作", path: "x" }] } : (() => { throw new Error(`no ${a.browser} user data`); })()),
    browser_open: (a) => {
      if (a.browser === "chrome" && process.env.FAKE_AAD_NO_CHROME) throw new Error("chrome is not installed");
      if (process.env.FAKE_AAD_START_ERROR) throw new Error(process.env.FAKE_AAD_START_ERROR);
      if (a.copy_profile && !a.close_running) throw new Error("the profile is in use by a running browser (PID 1234)");
      if (a.profile_dir) {
        const lock = join(a.profile_dir, ".aad-recording.lock");
        writeFileSync(lock, "", { flag: "wx" });
        profileLock = lock;
      }
      return { browser: a.browser, port: Number(process.env.FAKE_AAD_CDP_PORT ?? 9333), page_id: "PAGE1", profile_dir: a.profile_dir ?? scratch(), temporary_profile: !a.profile_dir };
    },
    browser_close: async () => {
      if (profileLock) {
        await new Promise((resolve) => setTimeout(resolve, Number(process.env.FAKE_AAD_CLOSE_MS ?? 0)));
        unlinkSync(profileLock);
        profileLock = null;
      }
      return { closed: true };
    },
    browser_record_start: () => ((recording = scratch()), { recording: true, out: recording }),
    browser_record_stop: () => {
      const step = (id: number, action: Record<string, unknown>, network: unknown[] = []) => JSON.stringify({ id, at_ms: 800 + id * 200, page_id: "PAGE1", frame_id: "", kind: "action", action: { url: "https://example.test/admin", ...action }, changes: [], screenshots: [], network });
      writeFileSync(join(recording, "steps.jsonl"), [JSON.stringify({ id: 0, kind: "baseline", action: { title: "后台" } }), step(1, { kind: "input", label: "商户号", value: "B-1001", control: { role: "textbox", name: "商户号" } }), step(2, { kind: "click", label: "开通", control: { role: "button", name: "开通" } }, [{ method: "POST", url: "https://example.test/api/refund/grant", status: 200 }]), JSON.stringify({ id: 3, at_ms: 1400, page_id: "PAGE1", kind: "mark", action: { note: "已启用" } })].join("\n") + "\n");
      mkdirSync(join(recording, "evidence"), { recursive: true });
      // The one call the task made, among what a page sends on its own: scripts, telemetry, a preflight, polling.
      const net = [
        { id: "req-1", type: "Script", request: { method: "GET", url: "https://example.test/static/app.3f2a.js" }, response: { status: 200 } },
        { id: "req-2", type: "Fetch", page_id: "PAGE1", started_ms: 1100, finished_ms: 1130, request: { method: "GET", url: "https://example.test/api/merchants/1001" }, response: { status: 200 }, step_id: 1, body: '{"name":"B-1001","status":"已启用"}' },
        ...[3, 4, 5].map((n) => ({ id: `req-${n}`, type: "XHR", request: { method: "POST", url: "https://mon.example.test/monitor_browser/collect", postData: '[{"events":[{"event":"click"}]}]' }, response: { status: 204 } })),
        { id: "req-6", type: "Preflight", request: { method: "OPTIONS", url: "https://example.test/api/refund/grant" }, response: { status: 204 } },
        { id: "req-7", type: "Fetch", page_id: "PAGE1", started_ms: 1300, finished_ms: 1330, step_id: 2, count: 1, request: { method: "POST", url: "https://example.test/api/refund/grant", postData: '{"merchant":"B-1001","token":"[REDACTED]"}' }, response: { status: 200 }, body: '{"ok":true}' },
        ...[8, 9, 10, 11, 12].map((n) => ({ id: `req-${n}`, type: "XHR", request: { method: "GET", url: `https://example.test/api/qr/check?t=${n}` }, response: { status: 200 }, body: '{"status":"waiting"}' })),
      ];
      writeFileSync(join(recording, "evidence", "network.jsonl"), net.map((q) => JSON.stringify(q)).join("\n") + "\n");
      mkdirSync(join(recording, "screenshots"), { recursive: true });
      writeFileSync(join(recording, "screenshots", "s1.png"), "png");
      writeFileSync(join(recording, "walkthrough.md"), "# 浏览器操作记录\n\n## 1. 填写「商户号」：B-1001\n\n## 2. 点击「开通」\n");
      return { out: recording, files: ["steps.jsonl", "evidence/network.jsonl"] };
    },
    control_targets: () => ({ resources: [{ resource_id: "browser.cdp:PAGE1", metadata: { page_id: "PAGE1", main_frame: true, url: process.env.FAKE_AAD_FRAME_URL } }] }),
    // A real page has more nodes than omem asks for: aad says the capture is truncated and refuses to act on it.
    control_observe: () => ({ nodes: [{ role: "document", target: { node_id: "doc" } }], truncated: !!process.env.FAKE_AAD_TRUNCATED }),
    control_act: () => ({ applied: true }),
    run_workflow: (a) => ({ status: "succeeded", name: a.name }),
  };
  createInterface({ input: process.stdin }).on("line", async (line) => {
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    if (process.env.FAKE_AAD_LOG) appendFileSync(process.env.FAKE_AAD_LOG, JSON.stringify(["mcp", msg.method, msg.params?.name ?? null, msg.params?.arguments ?? null]) + "\n");
    if (msg.method === "initialize") return out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} } } });
    let payload: unknown;
    let isError = false;
    try {
      payload = await tools[msg.params.name](msg.params.arguments ?? {});
    } catch (e) {
      payload = { code: "BROWSER.START_FAILED", message: (e as Error).message };
      isError = true;
    }
    out({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError } });
  });
}

switch (args[0]) {
  case "--version":
    console.log("aad 0.0.5");
    break;
  case "apps":
    // As `aad apps` prints it: the windows the accessibility tree lists, under `apps`.
    out({ count: 1, apps: [{ resource_id: "desktop.fake:notepad", provider: "desktop.fake", name: "记事本", metadata: { process_name: "notepad.exe", process_id: 7, window_id: "hwnd:1", title: "记事本" } }] });
    break;
  case "assist":
    if (args.includes("--probe-video")) out({ ffmpeg: { path: "ffmpeg", version: "7.1" }, encoders: { h264: "libx264" }, tried: [{ encoder: "libx264", hardware: false, ok: true, ms: 80 }] });
    else if (args.includes("--list-screens")) out({ monitors: [{ monitor: 0, name: "D1", primary: true, width: 800, height: 600 }], windows: [{ window: "0x1", title: "记事本", process_id: 7, minimized: false }, { window: "0x2", title: "隐藏", minimized: true }] });
    else assist();
    break;
  case "mcp":
    mcp();
    break;
  case "browser-record":
    out({ count: 2, steps: [{ id: "rec1", app: { provider: "browser.cdp", url: "https://example.test/admin" }, locator: { role: "textbox", name: "商户号" }, action: { type: "fill", value: "B-1001" } }, { id: "rec2", app: { provider: "browser.cdp", url: "https://example.test/admin" }, locator: { role: "button", name: "开通" }, action: { type: "click" } }], skipped: [], saved: { workflow_path: workflow(after("--save")) } });
    break;
  case "record": {
    // Until standard input closes, as `--until-stdin-closes` does.
    process.stdin.resume();
    process.stdin.on("end", () => out({ status: "ok", data: { stopped_by: "stdin_closed", count: 1, steps: [{ id: "rec1", app: { process: "notepad.exe" }, locator: { role: "button", name: "保存" }, action: { type: "click" } }], skipped: [{ reason: "无法识别操作的元素", summary: "click" }], saved: { workflow_path: workflow(after("--save")) } } }));
    break;
  }
  case "run":
    out({ status: "ok", data: { status: "succeeded", steps: 1 } });
    break;
  default:
    console.error(`fake aad: unknown command ${args[0]}`);
    process.exit(2);
}
