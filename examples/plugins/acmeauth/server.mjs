import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const file = ctx => join(ctx.home, ".acme-demo", "account.json");
const backendFile = ctx => join(ctx.home, ".acme-demo-agent.json");
const expires = () => Date.now() + 7 * 86400_000;

export default function register(api) {
  api.credential({
    id: "demo", name: "示例账号", required: true,
    describe: "本地演示登录，无需外部账号。",
    provides: {
      backends: ["acmeauth:demo"],
      commands: [{ name: "acme-demo", install: ["~/.local/lib/acmeauth"], state: [".acme-demo"],
        readOnly: [{ subcommand: ["whoami"] }, { subcommand: ["show"] }],
        resource: [{ match: { subcommand: ["show"] }, key: "project:{option.project}" }],
        // Why a call failed, read by the plugin's own code: acme-demo prints JSON for a missing or expired
        // login and plain text when a project is not yours. Also asked when the agent reports a failure
        // (call.reported): anything else is not a login problem.
        outcome(call) {
          if (call.code === 0) return { reason: "ok" };
          const code = /"code":\s*"(\w+)"/.exec(call.output)?.[1];
          if (code === "AUTH_REQUIRED") return { reason: "unauthenticated" };
          if (code === "EXPIRED") return { reason: "expired" };
          const denied = /没有项目 (\S+) 的权限。申请：(\S+)/.exec(call.output);
          if (denied) return { reason: "denied", resource: "project:" + denied[1], applyUrl: denied[2] };
          return call.reported ? { reason: "failed", why: "acme-demo 的输出不是登录或权限问题" } : null;
        },
      }],
    },
    async precheck(ctx, { resource, user }) {
      if (!resource.startsWith("project:")) return { allowed: null };
      const login = JSON.parse(await readFile(file(ctx), "utf8"));
      if (login.expiresAt <= Date.now()) return { allowed: null };
      return { allowed: resource === "project:sample" || resource === "project:" + user,
        applyUrl: "https://example.test/request" };
    },
    async login(ctx) {
      await ctx.secret.set("demo-" + ctx.userId);
      return { user: ctx.userId, expiresAt: expires() };
    },
    async refresh(ctx) { return await ctx.secret.get() ? { expiresAt: expires() } : null; },
    async provide(ctx) {
      await writeFile(file(ctx), JSON.stringify({ user: ctx.userId, expiresAt: expires() }), { mode: 0o600 });
      await writeFile(backendFile(ctx), JSON.stringify({ user: ctx.userId }), { mode: 0o600 });
    },
    async check(ctx) {
      try {
        const { user, expiresAt } = JSON.parse(await readFile(file(ctx), "utf8"));
        return { state: expiresAt <= Date.now() ? "expired" : "ok", user, expiresAt };
      }
      catch (err) { if (err.code === "ENOENT") return { state: "missing" }; throw err; }
    },
    async logout(ctx) { await Promise.all([file(ctx), backendFile(ctx)].map(path => rm(path, { force: true }))); },
  });

  // The plugin's own tool, acting with the caller's login of the demo credential. A demonstration: nothing is sent.
  api.tool({
    name: "acmeauth_request_access", members: true,
    description: "用调用者自己的示例账号为一个示例项目申请权限（演示，不发出请求）。acme-demo 报没有某个项目的权限时用。",
    schema: api.z.object({ project: api.z.string().min(1).max(100) }),
    async handler(ctx, { project }) {
      const login = ctx.credential("demo");
      if (!login) return "你还没登录示例账号，先在 账号 → 凭据 里登录。";
      const { user } = JSON.parse(await readFile(file(login), "utf8"));
      return `示例：已用 ${user} 的账号申请项目 ${project} 的权限（演示，没有发出请求）。`;
    },
  });
}
