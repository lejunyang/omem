/**
 * Markup some backends put in their own answers that no reader here renders: `<RichMediaReference>`
 * wraps a JSON list of the links a sentence cites. Read as plain Markdown links wherever an agent's
 * words reach people (tool arguments, saved answers, notifications), whichever backend wrote them.
 */
const TAG = /<RichMediaReference>([\s\S]*?)<\/RichMediaReference>/g;
const URL_RE = /https?:\/\/[^\s"'<>()\]\[]+/g;

function links(inner: string) {
  let urls: string[] = [];
  try {
    const parsed = JSON.parse(inner) as unknown;
    if (Array.isArray(parsed)) urls = parsed.filter((u): u is string => typeof u === "string").flatMap((u) => u.match(URL_RE) ?? []);
  } catch { /* not a JSON list: take the addresses it holds */ }
  if (!urls.length) urls = inner.match(URL_RE) ?? [];
  // A list that was linkified on the way keeps its JSON quote and bracket, encoded, at the end of an address.
  return [...new Set(urls.map((u) => u.replace(/(%22|%5D|%5B|\\)+$/gi, "")))];
}

export function plainAgentMarkup(text: string): string {
  if (!text.includes("<RichMediaReference>")) return text;
  return text.replace(TAG, (_, inner: string) => {
    const urls = links(inner);
    if (!urls.length) return inner.trim();
    return "（" + urls.map((u, i) => `[${urls.length > 1 ? `链接${i + 1}` : "链接"}](${u})`).join("　") + "）";
  }).replace(/<\/?RichMediaReference>/g, "");
}

/** The same over every string in a tool call's arguments. */
export function plainAgentMarkupDeep<T>(value: T): T {
  if (typeof value === "string") return plainAgentMarkup(value) as T;
  if (Array.isArray(value)) return value.map(plainAgentMarkupDeep) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainAgentMarkupDeep(v)])) as T;
  return value;
}
