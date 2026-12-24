// Channels carry a suffix for a second bot or a plugin (`lark:…`, `plugin:…`); the name is by what is before it.
const NAMES: Record<string, string> = { web: "网页", lark: "飞书", telegram: "Telegram", onebot: "QQ/微信", cli: "命令行", listen: "关注", demo: "演示", "mock-assist": "Mock", plugin: "插件" };

/** Where a conversation happens, as the list says it: the channel, and whether it is a topic or a group. */
export function channelLabel(channel: string, externalId?: string | null) {
  const kind = channel.split(":")[0]!;
  const key = externalId ?? "";
  return `${NAMES[kind] ?? kind}${key.includes("#") ? " · 话题" : /group|^oc_|^-/.test(key) ? " · 群" : ""}`;
}
