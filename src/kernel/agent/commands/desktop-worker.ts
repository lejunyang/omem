// Runs inside one desktop executor's PID, mount and network namespaces. Only
// the host sees its control socket. Every invocation uses the fixed aad binary.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { createServer as listener, connect } from "node:net";
import { lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";

const [, , socket, program] = process.argv;
const UNGATED = "[omem] 这个浏览器不是经 omem 打开的，没有请求守卫，aad 不操作它。用 `aad omem-browser open <资料名> [--url 网址]` 重新打开（还有 close、list），把返回的 port 设成 AAD_CDP_PORT；不要自己起 Chrome，也不要运行技能目录里的旧脚本。\n";
mkdirSync("/tmp/.omem-executor-tmp", { recursive: true });

/** The run is ending: close every browser open on a managed profile, and wait (a little) for each to let go. */
async function closeBrowsers() {
  // Profiles lent to this run (OMEM_BROWSER_LENT_ROOT) close the same way: their logins go back to their owners.
  const dirs: string[] = [];
  for (const root of [process.env.OMEM_BROWSER_PROFILES, process.env.OMEM_BROWSER_LENT_ROOT]) {
    if (!root) continue;
    try { dirs.push(...readdirSync(root).filter(n => !n.startsWith("@")).map(n => join(root, n))); } catch { /* none */ }
  }
  await Promise.all(dirs.map(async dir => {
    let port: number;
    try { port = Number(readFileSync(join(dir, "DevToolsActivePort"), "utf8").split("\n")[0]); } catch { return; }
    try {
      const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })).json() as { webSocketDebuggerUrl: string };
      await new Promise<void>(done => {
        const ws = new WebSocket(webSocketDebuggerUrl);
        const timer = setTimeout(() => { ws.close(); done(); }, 3000);
        ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
        ws.onclose = ws.onerror = () => { clearTimeout(timer); done(); };
      });
    } catch { return; }
    // The lock is a symbolic link to nothing: look at the link itself.
    const locked = () => { try { return !!lstatSync(join(dir, "SingletonLock")); } catch { return false; } };
    for (let i = 0; i < 30 && locked(); i++) await new Promise(r => setTimeout(r, 100));
  }));
}
const server = createServer({ maxHeaderSize: 4 << 20 }, (req, res) => {
  void (async () => {
    if (req.url === "/close-browsers") {
      await closeBrowsers();
      res.writeHead(200).end();
      return;
    }
    const endpoint = /^\/endpoint\/(\d{1,5})$/.exec(req.url ?? "");
    if (endpoint) {
      const port = Number(endpoint[1]);
      if (port < 1 || port > 65535) throw new Error("端口无效");
      const forward = listener(client => {
        const peer = connect(port, "127.0.0.1");
        client.on("error", () => peer.destroy()).on("close", () => peer.destroy());
        peer.on("error", () => client.destroy()).on("close", () => client.destroy());
        client.pipe(peer).pipe(client);
      });
      forward.listen(join(dirname(socket!), String(port)));
      await once(forward, "listening"); res.writeHead(200).end(); return;
    }
    const { args, cwd, port, logins } = JSON.parse(Buffer.from(String(req.headers["x-omem-call"]), "base64").toString());
    const managed = args[0] === "omem-browser";
    if (managed && args.includes("--chrome")) throw new Error("浏览器由宿主选择");
    const env = { ...process.env, ...(port && { AAD_CDP_PORT: String(port) }) };
    if (managed) Object.assign(env, { OMEM_BROWSER_EXECUTOR: "1", OMEM_BROWSER_PROXY: process.env.HTTPS_PROXY });
    if (managed && logins) env.OMEM_BROWSER_LOGINS = JSON.stringify(logins);
    const child = spawn(managed ? process.execPath : program!, managed ? ["/tmp/.omem-browser.mjs", ...args.slice(1)] : args,
      { cwd, env, detached: true });
    const stop = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null)
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
    };
    res.once("close", stop);
    try {
      const closed = once(child, "close");
      child.stdin.on("error", () => req.unpipe(child.stdin));
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.flushHeaders();
      req.pipe(child.stdin);
      // A browser the agent started itself has nobody holding its request gate, and aad leaves it alone.
      let tail = "", ungated = false;
      async function forward(stream: NodeJS.ReadableStream, fd: number) {
        for await (const chunk of stream) {
          if (!managed && fd === 1 && !ungated) { tail = (tail + Buffer.from(chunk).toString()).slice(-4096); ungated = tail.includes("BROWSER.REQUEST_GATE"); }
          if (!res.write(JSON.stringify([fd, Buffer.from(chunk).toString("base64")]) + "\n"))
            await once(res, "drain");
        }
      }
      const [[code]] = await Promise.all([closed, forward(child.stdout, 1), forward(child.stderr, 2)]);
      if (ungated) res.write(JSON.stringify([2, Buffer.from(UNGATED).toString("base64")]) + "\n");
      res.end(JSON.stringify([0, code ?? 1]) + "\n");
    } finally { stop(); }
  })().catch(e => {
    if (res.headersSent) res.end(JSON.stringify([2, Buffer.from(String(e)).toString("base64")]) + "\n" + JSON.stringify([0, 126]) + "\n");
    else res.writeHead(500).end(String(e));
  });
});
server.listen(socket, () => process.stdout.write("ready\n"));
