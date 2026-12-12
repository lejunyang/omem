import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import WebSocket, { WebSocketServer } from "ws";

const args = process.argv.slice(2);
const log = (event: string) => appendFileSync(process.env.FAKE_AACTL_LOG!, JSON.stringify({ event, args, pid: process.pid }) + "\n");
log("start");
const answer = (data: unknown) => console.log(JSON.stringify({ schemaVersion: "1.0", ok: true, data }));
const fail = (message: string, code = "DEVICE_UNREACHABLE") => {
  console.log(JSON.stringify({ schemaVersion: "1.0", ok: false, error: { code, message } }, null, 2));
  process.exitCode = 1;
};

const serial = args[args.indexOf("--device") + 1];
const model = "示例手机";
if (args[0] === "version") answer({ version: "0.0.1" });
else if (args[0] === "doctor") answer({ adbPath: process.env.FAKE_AACTL_ADB });
else if (args[0] === "devices") {
  if (args[1] === "list") answer({ devices: [
    { serial: "demo-usb", state: "device", model },
    { serial: "demo-offline", state: "offline" },
    ...(process.env.FAKE_AACTL_ATTACHED ? [{ serial: process.env.FAKE_AACTL_ATTACHED, state: "device", model }] : []),
  ] });
  else if (args[1] === "connect") {
    if (args[2] === "unreachable.example.test:5555") fail("无线设备连不上");
    else answer({ endpoint: args[2] });
  }
  else if (args[1] === "disconnect" && process.env.FAKE_AACTL_ADB) fail("Unknown devices command", "INVALID_ARGUMENT");
  else if (args[1] === "disconnect") answer({});
  else fail("未知设备命令");
} else if (args[0] !== "assist" || !args.includes("--until-stdin-closes")) fail("未知参数");
else if (serial.startsWith("failed")) fail("设备还没有授权调试");
else {
  const token = "fake-aactl-token";
  const authorized = (url: string) => new URL(url, "http://local").searchParams.get("token") === token;
  const server = createServer((req, res) => {
    if (!authorized(req.url!)) { res.writeHead(401).end(); return; }
    res.end("示例设备画面");
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (!authorized(req.url!)) { socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n"); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.send(JSON.stringify({ type: "ready", pid: process.pid }));
      ws.on("message", (data, binary) => {
        if (String(data) === '{"type":"demo-drop"}') { process.exit(5); }
        if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary });
      });
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address() as { port: number };
    console.log(JSON.stringify({
      url: `http://127.0.0.1:${addr.port}/?token=${token}`,
      websocket: `ws://127.0.0.1:${addr.port}/ws?token=${token}`,
      source: "android", view_only: false, codecs: ["h264", "jpeg"], token,
      device: { serial, model, width: 1080, height: 1920, rotation: 0 },
    }));
  });
  process.stdin.resume();
  process.stdin.once("end", () => { log("stdin-closed"); process.exit(); });
}
