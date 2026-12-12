import type { WebProvider } from "../types.ts";
import { webJson } from "../http.ts";

const base = "https://generativelanguage.googleapis.com/v1beta/interactions";
const headers = (key: string) => ({ "x-goog-api-key": key, "Api-Revision": "2026-05-20" });
export const gemini: WebProvider = {
  id: "gemini", name: "Gemini Deep Research", capabilities: ["research"],
  supports: { since: false, domains: false, language: false, limit: 0 },
  prices: { research: { quick: 5, standard: 5, deep: 5 } },
  free: { description: "无免费额度；按 tokens 和搜索计费，本机每任务预留 $5 估算，实际账单可能更高。复用 Google AI 提供方密钥" },
  docs: "https://ai.google.dev/gemini-api/docs/deep-research",
  research: {
    domains: "none",
    async start(key, input) {
      const r = await webJson<{ id: string }>(base, headers(key), { input: input.question, agent: "deep-research-preview-04-2026", background: true });
      return r.id;
    },
    async poll(key, id) {
      const r = await webJson<{ status: string; output_text?: string; steps?: { content?: { type: string; text?: string }[] }[] }>(`${base}/${encodeURIComponent(id)}`, headers(key));
      if (["failed", "cancelled"].includes(r.status)) return { status: "failed", error: "Gemini 深度调研失败或取消" };
      if (r.status !== "completed") return { status: "pending" };
      const last = r.steps?.at(-1)?.content ?? [];
      return { status: "completed", text: r.output_text ?? last.filter(x => x.type === "text").map(x => x.text ?? "").join("\n"), sources: [] };
    },
  },
};
