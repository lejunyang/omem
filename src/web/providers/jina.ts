import type { WebProvider } from "../types.ts";
import { boundedText, webFetch } from "../http.ts";

export const jina: WebProvider = {
  id: "jina", name: "Jina Reader", capabilities: ["read"],
  supports: { since: false, domains: false, language: false, limit: 0 }, prices: { read: 0.02 },
  free: { description: "按输出 tokens 计费，新 Key 赠送额度以控制台为准；本机按每页 20,000 tokens 估算" },
  docs: "https://jina.ai/reader",
  async read(key, url) {
    const r = await webFetch(`https://r.jina.ai/${url}`, { headers: { authorization: `Bearer ${key}`, "X-Return-Format": "markdown", "X-Token-Budget": "20000" } });
    const body = await boundedText(r);
    return { title: url, url, ...body, provider: "jina" };
  },
};
