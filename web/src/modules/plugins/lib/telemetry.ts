/**
 * 插件上报 (docs/v2/kernel/plugin-telemetry.md): the words for what a plugin may receive, shared by the plugin card
 * (components/PluginTelemetry), its trust dialog, the member's account page and the error records.
 */
export type TelemetryLevel = "metrics" | "meta" | "content";
export type TelemetryContent = "session" | "tool-io" | "messages";
export type TelemetryDeclared = { events: string[]; level: TelemetryLevel; content: TelemetryContent[]; members: boolean; sendsTo: string[] };
export type TelemetryGrant = { enabled: boolean; service: boolean; spaces: string[]; level: TelemetryLevel; content: TelemetryContent[]; members: boolean };
export type PluginTelemetry = {
  declared: TelemetryDeclared;
  grant: TelemetryGrant;
  effective: { level: TelemetryLevel; content: TelemetryContent[]; events: string[] };
  stats: { delivered: number; failed: number; dropped: number };
  /** 订阅的全名（<插件>:telemetry:<订阅>）；旧服务没有这一项。 */
  subscriptions?: string[];
};

export const LEVELS: TelemetryLevel[] = ["metrics", "meta", "content"];
export const LEVEL_NAME: Record<TelemetryLevel, string> = { metrics: "度量", meta: "概况", content: "内容" };
/** What a level adds, one sentence each. */
export const LEVEL_HINT: Record<TelemetryLevel, string> = {
  metrics: "只有次数、用时、状态、模型和错误代码，没有任何文字",
  meta: "再加上运行和提问的标题、错误信息（去掉路径和令牌）",
  content: "再加上会话内容：下面勾选的类别原样交出，只遮盖密钥",
};
export const CONTENT_NAME: Record<TelemetryContent, string> = { session: "提示词、输出和思考", "tool-io": "工具参数和结果", messages: "会话消息" };
export const DOMAIN_NAME: Record<string, string> = {
  run: "运行", tool: "工具", usage: "用量", error: "错误", health: "服务状态", audit: "审计", notify: "通知", content: "会话内容",
};
export const domains = (events: string[]) => events.map((d) => DOMAIN_NAME[d] ?? d).join("、");
export const contents = (list: TelemetryContent[]) => list.map((c) => CONTENT_NAME[c] ?? c).join("、");

/** The declaration in one sentence, for the trust dialog: “上报运行数据：运行、工具、错误，最高到概况；…”. */
export function declaredLine(d: TelemetryDeclared) {
  return [
    `上报运行数据给插件：${domains(d.events)}，最高到“${LEVEL_NAME[d.level]}”级别`,
    d.level === "content" && d.content.length ? `可申请会话内容（${contents(d.content)}）` : "",
    d.members ? "可申请成员的运行" : "",
    d.sendsTo.length ? `它说发到 ${d.sendsTo.join("、")}` : "没写发到哪里",
  ].filter(Boolean).join("；") + "。你单独打开后才发。";
}

/** Error records (`GET /api/incidents`, src/kernel/base/diagnostics/incidents.ts). */
export type Incident = {
  id: string; area: string; code: string; severity: "info" | "warn" | "error" | "fatal"; message: string;
  count: number; firstAt: string; lastAt: string; runId: string | null; spaceId: string | null;
};
export const AREA_NAME: Record<string, string> = {
  host: "服务进程", run: "运行", tool: "工具", backend: "AI 后端", sandbox: "沙箱", command: "命令", channel: "渠道",
  scheduler: "定时任务", sync: "设备同步与备份", plugin: "插件", search: "检索",
};
export const SEVERITY_NAME: Record<Incident["severity"], string> = { info: "提示", warn: "警告", error: "错误", fatal: "致命" };
