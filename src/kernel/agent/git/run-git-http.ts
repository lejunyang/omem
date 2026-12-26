import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { authorizeCloudGit, validateCloudGitIdentity } from "../backends/cloud-tools.ts";
import { exchangeGit, gitRunEvent, importRunGit, runGitExchange, type GitExchange } from "./run-git.ts";

export const RUN_GIT_ROUTE = "/api/runs/:id/git/*";
const SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);

function ticket(authorization = "") {
  if (/^Bearer /i.test(authorization)) return authorization.slice(7);
  if (/^Basic /i.test(authorization)) {
    const value = Buffer.from(authorization.slice(6), "base64").toString("utf8");
    const colon = value.indexOf(":");
    if (colon >= 0) return value.slice(colon + 1);
  }
  return "";
}

/** CGI headers may be split across chunks. Only this small header is buffered, never the pack. */
async function backend(app: App, exchange: GitExchange, req: FastifyRequest, reply: FastifyReply, path: string, query: string) {
  const execPath = await exchangeGit(exchange.path, ["--exec-path"]);
  const child = spawn(join(execPath, process.platform === "win32" ? "git-http-backend.exe" : "git-http-backend"), [], {
    cwd: exchange.path, windowsHide: true,
    env: { ...process.env, GIT_PROJECT_ROOT: exchange.path, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: "/" + path,
      REQUEST_METHOD: req.method, QUERY_STRING: query, CONTENT_TYPE: req.headers["content-type"] ?? "",
      CONTENT_LENGTH: req.headers["content-length"] ?? "", HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
      HTTP_GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""), REMOTE_USER: "omem", REMOTE_ADDR: req.ip,
      GIT_CONFIG_PARAMETERS: "'core.hooksPath=" + join(exchange.path, "hooks").replace(/'/g, "'\\''") + "'" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  exchange.children.add(child);
  const done = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  // Listen immediately so a spawn failure does not become an unhandled rejection during streaming.
  void done.catch(() => {});
  let stderr = "";
  child.stderr.on("data", chunk => { if (stderr.length < 2000) stderr += chunk.toString().slice(0, 2000 - stderr.length); });
  child.stdin.on("error", () => {}); // Backend may reject before it consumes the request.
  const disconnected = new AbortController();
  const disconnect = () => { if (!reply.raw.writableEnded) { disconnected.abort(); child.kill(); } };
  reply.raw.once("close", disconnect);
  req.raw.pipe(child.stdin);
  let header = Buffer.alloc(0);
  let headersDone = false;
  try {
    for await (const chunk of child.stdout) {
      let body: Buffer = chunk;
      if (!headersDone) {
        header = Buffer.concat([header, chunk]);
        const match = /\r?\n\r?\n/.exec(header.toString("latin1"));
        if (!match) {
          if (header.length > 16384) throw new Error("Git CGI 响应头过长");
          continue;
        }
        if (match.index > 16384) throw new Error("Git CGI 响应头过长");
        const status: { code: number } = { code: 200 };
        const headers: Record<string, string> = {};
        for (const line of header.subarray(0, match.index).toString("latin1").split(/\r?\n/)) {
          const colon = line.indexOf(":");
          if (colon < 0) throw new Error("Git CGI 响应头格式错误");
          const key = line.slice(0, colon).toLowerCase();
          const value = line.slice(colon + 1).trim();
          if (key === "status") status.code = Number(value.split(" ")[0]);
          else headers[key] = value;
        }
        reply.raw.writeHead(status.code, headers);
        body = header.subarray(match.index + match[0].length);
        header = Buffer.alloc(0);
        headersDone = true;
      }
      if (body.length && !reply.raw.write(body)) await once(reply.raw, "drain", { signal: disconnected.signal });
    }
    const code = await done;
    if (code !== 0 || !headersDone) throw new Error("Git HTTP 后端失败：" + stderr);
    return reply.raw.statusCode;
  } finally {
    req.raw.unpipe(child.stdin);
    reply.raw.removeListener("close", disconnect);
    child.kill();
    await done.catch(() => {});
    exchange.children.delete(child);
  }
}

export function registerRunGitRoutes(server: FastifyInstance, app: App) {
  server.route({ url: RUN_GIT_ROUTE, method: ["GET", "POST"], exposeHeadRoute: false,
    // Take over before Fastify body parsing, including application/x-git-* and gzip payloads.
    onRequest: async (req, reply) => {
      if (!app.config.agents.cloudTools.git) throw new HttpError(404, "Git 端点未开启");
      const { id, "*": path } = req.params as { id: string; "*": string };
      const url = new URL(req.raw.url!, "http://localhost");
      const service = req.method === "GET" ? url.searchParams.get("service") : path;
      if (!(req.method === "GET" && path === "info/refs" || req.method === "POST" && SERVICES.has(path)) || !service || !SERVICES.has(service))
        throw new HttpError(404, "未知 Git 服务");
      const secret = ticket(req.headers.authorization);
      if (!secret) { reply.header("WWW-Authenticate", 'Basic realm="omem"'); throw new HttpError(401, "需要本轮 Git 凭据"); }
      // Validate credentials before looking up a workspace, including a retired ticket after cleanup.
      const write = service === "git-receive-pack";
      const identity = await (await import("../../identity/login/cloud-identity.ts")).authenticateCloudIdentity(app, String(req.headers["x-omem-identity"] ?? "")).catch(() => undefined);
      let grant;
      try { grant = await authorizeCloudGit(app, secret, id, write, undefined, identity); }
      catch (error) {
        if (error instanceof HttpError && error.status === 401) reply.header("WWW-Authenticate", 'Basic realm="omem"');
        throw error;
      }
      const exchange = await runGitExchange(app, id);
      await validateCloudGitIdentity(app, grant, exchange.probe ? undefined : exchange.space, identity);
      reply.hijack();
      const operation = req.method === "POST";
      const title = write ? "云端 push" : "云端 clone / fetch";
      try {
        const before = write && operation ? await exchangeGit(exchange.path, ["rev-parse", `refs/heads/${exchange.branch}`]) : "";
        const status = await backend(app, exchange, req, reply, path, url.search.slice(1));
        if (operation) {
          const after = write ? await exchangeGit(exchange.path, ["rev-parse", `refs/heads/${exchange.branch}`]) : "";
          const accepted = status === 200 && (!write || before !== after);
          await gitRunEvent(app, id, title, accepted ? "completed" : "failed", write && before === after ? "交换分支未更新，推送被拒收或没有新提交" : undefined);
          if (write && before !== after && !exchange.deferred && !exchange.probe) await importRunGit(app, exchange);
        }
        reply.raw.end();
      } catch (error) {
        if (operation && !exchange.stopped) await gitRunEvent(app, id, title, "failed", (error as Error).message.replace(/oct_[\w-]+/g, "[云端凭据]").slice(0, 500));
        if (!reply.raw.headersSent) reply.raw.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        reply.raw.end("Git 交换请求失败");
      }
    }, handler: async () => {} });
}
