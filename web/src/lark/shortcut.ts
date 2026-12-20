/** Use explicit target URLs for the two entries that have no selected messages. */
export function shortcutLinks(appId: string, base: string) {
  const home = `https://applink.feishu.cn/client/web_app/open?appId=${encodeURIComponent(appId)}&mode=sidebar`;
  // A desktop sidebar can be reused across chats. Always start with the new trigger.
  const target = (key: string) => home + "&reload=true&lk_target_url=" + encodeURIComponent(`${base}/lark/?shortcut=${key}`);
  return [
    { label: "消息快捷操作", url: home },
    { label: "聊天框 + 号", url: target("chat") },
    { label: "机器人私聊快捷操作", url: target("create") },
  ];
}

export function shortcutEntry(q: URLSearchParams) {
  const scene = q.get("shortcut");
  if (scene === "chat" || scene === "create") return scene;
  const from = [q.get("from"), q.get("required_launch_ability")];
  if (from.includes("plus_menu") || from.includes("chat_plus_menu")) return "chat";
  if (from.includes("message_action") || q.has("bdp_launch_query")) return "message";
  return null;
}

export function triggerCode(q: URLSearchParams) {
  const direct = q.get("triggerCode") || q.get("__trigger_id__") || q.get("trigger_code");
  if (direct) return direct;
  try {
    const launch = JSON.parse(q.get("bdp_launch_query") || "{}");
    const code = launch.__trigger_id__ || launch.triggerCode || launch.trigger_code;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

export const launchKeys = ["shortcut", "from", "required_launch_ability", "bdp_launch_query", "triggerCode", "__trigger_id__", "trigger_code"];
