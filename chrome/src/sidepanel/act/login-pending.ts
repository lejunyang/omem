import { pendingReason, type BridgePendingView } from "../../shared/bridge/bridge-view";

// 「操作」页等你批准的卡片里，登录态的两种：助手提议一份设定（omem 那边 browser_login_propose 建的提问，
// 路径 /login-state/propose），和存、切、停用的写操作判定（扩展 login-state-task.ts 的 judge，路径 /login-state/<动作>）。
// 两种的 body 都是一个“中文字段名 → 文字”的 JSON（omem 的 proposalBody、扩展的 loginStateSummary），没有任何值。
// 这里把它摆成几行“字段：内容”，代替通用卡片上的“POST 主机 路径”和折起来的 JSON。后台给的字段不改。

export interface LoginPendingRow {
  label: string;
  value: string;
  /** 键名列表、地址：用等宽字，能换行 */
  mono?: boolean;
}

export interface LoginPendingView {
  kind: "propose" | "switch";
  title: string;
  reason: string;
  rows: LoginPendingRow[];
  /** 批准按钮上的字：提议的卡片是“存成这份设定”（omem 提问里第一个选项就是它） */
  approveText: string;
}

const PROPOSE_ORDER: Array<{ key: string; label: string; mono?: boolean }> = [
  { key: "档案", label: "档案" },
  { key: "站点", label: "站点", mono: true },
  { key: "Cookie 键", label: "Cookie", mono: true },
  // 侧边栏窄（320 起），字段名用短的中文叫法，值那一列才放得下键名
  { key: "本地存储键", label: "本地存储", mono: true },
  { key: "会话存储键", label: "会话存储", mono: true },
  { key: "身份探针", label: "认账号", mono: true },
  { key: "理由", label: "助手的理由" }
];

/** body 是 JSON 对象且值都是文字才用；遮盖过、截断过解析不了的返回 null（卡片照通用的样子显示） */
function parseBody(body: string | undefined): Record<string, string> | null {
  if (!body) return null;
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return null;
  }
}

/**
 * 登录态的待批卡片怎么摆；不是登录态的返回 null。
 * names：档案 id → 名字（扩展自己存的档案）。切换的摘要里“档案”常常是 id（助手给的是 profileId），换成名字本人才认得出。
 */
export function loginPendingView(item: BridgePendingView, names: Record<string, string> = {}): LoginPendingView | null {
  const match = /^\/login-state\/(propose|capture|apply|disable)$/.exec(item.path);
  if (!match) return null;
  const action = match[1]!;
  const body = parseBody(item.body) ?? {};
  const profile = body["档案"] ? names[body["档案"]] ?? body["档案"] : "";
  if (action === "propose") {
    const rows = PROPOSE_ORDER.flatMap(({ key, label, mono }) => {
      const value = key === "档案" ? profile || "新建一份" : body[key];
      return value ? [{ label, value, ...(mono ? { mono } : {}) }] : [];
    });
    return {
      kind: "propose",
      title: "助手提议一份登录态设定",
      // omem 给这类提问固定的规则名“登录态设定”：不是本人写的规则，卡片上换成一句说明
      reason: "保存后这份档案存和切只管列出的键；值仍只在这个浏览器里",
      rows: rows.length ? rows : [{ label: "站点", value: item.host, mono: true }],
      approveText: "存成这份设定"
    };
  }
  const title = body["动作"] || (action === "capture" ? "把现在的登录存成一份" : action === "apply" ? "切到登录态档案" : "停用登录态档案");
  const rows: LoginPendingRow[] = [];
  if (action !== "disable" || body["档案"]) rows.push({ label: "档案", value: profile || "当前在用的" });
  rows.push({ label: "站点", value: body["站点"] || item.host, mono: true });
  // 没有本人写的规则时 omem 填的是“未配置放行规则”：说清楚为什么要批准，而不是像一条规则的名字
  const reason = !item.rule || item.rule === "未配置放行规则" ? "存和切登录态算一次写操作：你不在场时要你批准" : pendingReason(item);
  return { kind: "switch", title, reason, rows, approveText: "批准" };
}
