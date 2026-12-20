/** Feishu supplies the launch scene for messages and the chat plus menu. */
export function shortcutLinks(appId: string, base: string) {
  const home = `https://applink.feishu.cn/client/web_app/open?appId=${encodeURIComponent(appId)}&mode=sidebar`;
  return [
    { label: "消息快捷操作", url: home },
    { label: "聊天框 + 号", url: home },
    { label: "机器人私聊快捷操作", url: home + "&reload=true&lk_target_url=" + encodeURIComponent(`${base}/lark/?shortcut=create`) },
  ];
}

export function shortcutEntry(q: URLSearchParams) {
  const scene = q.get("shortcut");
  if (scene === "chat" || scene === "create") return scene;
  const from = [q.get("from"), q.get("required_launch_ability")];
  // Both launches can carry bdp_launch_query. Check desktop and mobile scene markers first.
  if (from.some(value => value === "plus_menu_p2p" || value === "plus_menu_group" || value === "chat_action"
    || value === "plus_menu" || value === "chat_plus_menu")) return "chat";
  if (from.includes("message_action") || q.has("bdp_launch_query")) return "message";
  return null;
}

export function triggerCode(q: URLSearchParams) {
  const direct = q.get("triggerCode") || q.get("__trigger_id__") || q.get("trigger_code");
  if (direct) return direct;
  try {
    const launch = JSON.parse(q.get("bdp_launch_query") || "{}");
    const code = launch.__trigger_id__ || launch.trigger_id || launch.triggerCode || launch.trigger_code;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}

export const launchKeys = ["shortcut", "from", "required_launch_ability", "bdp_launch_query", "triggerCode", "__trigger_id__", "trigger_code"];
