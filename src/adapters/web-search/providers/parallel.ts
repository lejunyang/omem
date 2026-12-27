import type { ResearchSource, WebProvider } from "../types.ts";
import { webJson } from "../http.ts";

const base = "https://api.parallel.ai/v1/tasks/runs";
export const parallel: WebProvider = {
  id: "parallel", name: "Parallel", capabilities: ["research"],
  supports: { since: false, domains: true, language: false, limit: 0 },
  prices: { research: { quick: 0.1, standard: 0.1, deep: 0.3 } },
  free: { description: "试用 credits 以账号控制台为准" }, docs: "https://docs.parallel.ai/api-reference/tasks/create-task-run",
  research: {
    domains: "filter",
    async start(key, input) {
      const r = await webJson<{ run_id: string }>(base, { "x-api-key": key }, {
        input: input.question, processor: input.depth === "deep" ? "ultra" : "pro", task_spec: { output_schema: { type: "text" } },
        ...(input.domains?.length ? { source_policy: { include_domains: input.domains } } : {}),
      });
      return r.run_id;
    },
    async poll(key, id) {
      const url = `${base}/${encodeURIComponent(id)}`;
      const r = await webJson<{ status: string; is_active: boolean }>(url, { "x-api-key": key });
      if (r.is_active) return { status: "pending" };
      if (r.status !== "completed") return { status: "failed", error: "Parallel 调研失败或需要外部动作" };
      const result = await webJson<{ output: { content: string; basis?: { citations?: ResearchSource[] }[] } }>(`${url}/result`, { "x-api-key": key });
      return { status: "completed", text: result.output.content, sources: (result.output.basis ?? []).flatMap(b => b?.citations ?? []) };
    },
  },
};
