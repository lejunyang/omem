import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "../../src/core/util.ts";
import type { PluginApi } from "../../src/kernel/modules/plugins/types.ts";
import { maxMinutes, measurement, queryRequest, querySchema, readJson } from "./query.ts";

const connector = "prometheus-read";
function endpoint(raw: string | undefined) {
  try {
    if (!raw || /[?#\\]/.test(raw)) return null;
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash ||
      !/^\/(?:[a-zA-Z0-9_~-]+\/)*[a-zA-Z0-9_~-]*$/.test(u.pathname)) return null;
    return u.href.replace(/\/+$/, "");
  } catch { return null; }
}
const bearer = /^[A-Za-z0-9._~+\/-]{1,3998}={0,2}$/;
const connectionId = (base: string, token: boolean) => createHash("sha256").update(base).digest("hex") + (token ? "-bearer" : "-anonymous");
const creds = z.strictObject({ endpoint: z.string(), token: z.string().regex(bearer).optional() });
const whoami = z.object({ status: z.literal("success"), data: z.object({ resultType: z.literal("vector"),
  result: z.tuple([z.object({ value: z.tuple([z.number(), z.literal("1")]) })]) }) });
export default function register(api: PluginApi) {
  const base = () => endpoint(api.appConfig(connector).endpoint);
  const allowsAnonymous = () => api.appConfig(connector).allowAnonymous === "yes";
  api.connector({
    id: connector, channel: connector, identity: false, label: "Prometheus 只读",
    group: "工作数据", docs: "https://prometheus.io/docs/prometheus/latest/querying/api/",
    appFields: [{ key: "endpoint", label: "信任的 HTTPS 服务地址", hint: "填写 Prometheus base URL，可含反代路径，不含 /api/v1/query" },
      { key: "allowAnonymous", label: "允许无令牌", optional: true, hint: "只有本来就能在受控网络匿名查询的地址才填 yes" }],
    unavailable: app => !app.config.auth.connectors.includes(connector) ? "实例管理员还没有开放此连接"
      : base() ? null : "实例管理员还没有配置 HTTPS 监控地址",
    apiBase: app => app.config.auth.connectors.includes(connector) ? base() : null,
    credentialBinding(_app, id) {
      const b = base();
      return !!b && _app.config.auth.connectors.includes(connector) &&
        (id.startsWith(connectionId(b, true) + ".") || (allowsAnonymous() && id.startsWith(connectionId(b, false) + ".")));
    },
    credentials: {
      fields: [{ key: "endpoint", label: "确认连接的 HTTPS 服务地址" }, { key: "token", label: "只读 Bearer Token", secret: true, optional: true }],
      async verify(_app, values) {
        const b = base(), parsed = creds.safeParse(values);
        if (!b || !parsed.success || endpoint(parsed.data.endpoint) !== b || (!parsed.data.token && !allowsAnonymous())) throw new HttpError(400, "请核对监控地址与只读令牌");
        const signal = AbortSignal.timeout(8_000);
        try {
          const url = new URL(b + "/api/v1/query");
          url.search = new URLSearchParams({ query: "vector(1)", timeout: "5s" }).toString();
          const r = await api.fetch(url, { headers: { accept: "application/json", ...(parsed.data.token ? { authorization: "Bearer " + parsed.data.token } : {}) }, redirect: "manual", signal });
          if (!whoami.safeParse(await readJson(r, signal)).success || base() !== b ||
            !_app.config.auth.connectors.includes(connector) || (!parsed.data.token && !allowsAnonymous())) throw new Error();
        } catch { throw new HttpError(502, "无法验证 Prometheus 只读连接"); }
        return { accountId: connectionId(b, !!parsed.data.token) + "." + randomUUID(), accountName: "Prometheus 只读" };
      },
    },
    sign(_app, { url, headers }, secret) {
      const b = base(), parsed = creds.safeParse(JSON.parse(secret));
      if (!b || !parsed.success || endpoint(parsed.data.endpoint) !== b || !_app.config.auth.connectors.includes(connector) ||
        (!parsed.data.token && !allowsAnonymous()) || url.href.split("?")[0] !== b + "/api/v1/query" || url.hash) throw new Error("监控地址已变或请求不在只读查询入口内");
      if (parsed.data.token) headers.set("authorization", "Bearer " + parsed.data.token);
      else headers.delete("authorization");
    },
  });
  api.metricProvider({
    id: "scrape-window", label: "Prometheus 原始采样", querySchema,
    fixedWindow: { readOnly: true, sourceVersion: "prometheus-raw-v1", connection: connector, maxMinutes, maxLagWindows: 2 },
    async collect(ctx, request) {
      if (request.metrics.length !== 1) throw new Error("Prometheus 固定窗每次只读取一个指标");
      const query = querySchema.parse(request.metrics[0].query), timing = queryRequest(query, request);
      if (!timing) return { status: "partial", revision: 0 };
      const conn = await ctx.connection(connector);
      if (!conn?.base || conn.shared) throw new Error("Prometheus 只读连接不可用");
      const response = await conn.fetch(timing.path, { headers: { accept: "application/json" }, signal: ctx.signal });
      return measurement(await readJson(response, ctx.signal), query, request, timing);
    },
  });
}
