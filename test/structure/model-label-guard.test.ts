import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { scanModelIds } from "./model-label-scan.ts";

/**
 * Where a model is shown to a person: the pages, the Feishu cards, the command line, the chat commands and
 * the notices and status lines about backends. There a model goes through the one helper
 * (`modelLabel` / `aiLine`, web/src/modules/agent/lib/model-names.ts and src/kernel/agent/ai/model-names.ts),
 * so a Doubao numeric ID or an endpoint ID (`ep-…`) never shows as it is.
 */
const SCOPE = [
  "web/src",
  "src/adapters/channels/lark",
  "src/app/cli",
  "src/app/setup",
  "src/loops/chat/commands.ts",
  "src/loops/chat/commands",
  "src/loops/coding/code-stops.ts",
  "src/context/work/work-board.ts",
  "src/kernel/agent/backends/capacity.ts",
  "src/kernel/agent/accounts/quota.ts",
  "src/kernel/agent/accounts/space-payer.ts",
  "src/kernel/agent/run/runner.ts",
  "src/kernel/agent/run/dispatch.ts",
  "src/kernel/agent/session/sessions.ts",
  // “使用 AI：后端 · 模型 · 强度”, the status line every run starts with.
  "src/kernel/agent/types.ts",
  // The `/ai` command's replies and its choice of models, and the queue line of a backend that waits.
  "src/kernel/agent/backends/ai-command.ts",
  "src/kernel/agent/acp/watch.ts",
  // Long tasks: the follow-up AI on the progress card, in the notices and in `/跟进`.
  "src/loops/supervise",
  "src/loops/studies/auto-follow.ts",
  // The quality page's writer and checker AI: kept as IDs, named in the response (qualityOverview).
  "src/context/sources/quality",
  "src/context/wiki/verify.ts",
  // The AI rules' preview card, the snapshot a front desk relays, and what the tools that switch an AI say they did.
  "src/kernel/agent/prompt/ai-policy-proposal.ts",
  "src/loops/chat/front-desk.ts",
  "src/kernel/tools/models.ts",
  "src/loops/coding/loop/advance.ts",
];
/** Left out, each for its reason. */
const OUTSIDE = [
  // The data page is being rebuilt in another delegation; it calls the helper itself.
  "web/src/modules/insights/",
  // A phone's hardware model, not an AI model.
  "web/src/modules/remote/",
  // Vector and rerank model names the owner typed, not an agent's model ID.
  "web/src/modules/search/",
  // The helper itself.
  "web/src/modules/agent/lib/model-names.ts",
];
/**
 * Where a backend is chosen or shown on its own, with no model beside it: the AI pickers (“跟随默认（…）”, a backend
 * that is gone), the review pages and the chat commands that pick a backend (`/agent`, `/model`). A backend's ID
 * there is looked for too, not only beside a model.
 */
const BACKEND_ALONE = [
  "web/src/modules/agent/components/AiDefaults.vue",
  "web/src/modules/agent/components/AiPickRow.vue",
  "web/src/modules/coding/",
  "src/loops/chat/commands.ts",
  // The session commands (`/status`: the backend a conversation's agent session is on).
  "src/loops/chat/commands/",
  "src/kernel/agent/backends/ai-command.ts",
];

const files = (root: string): string[] =>
  statSync(root).isDirectory()
    ? readdirSync(root).flatMap((n) => files(join(root, n)))
    : /\.(ts|vue)$/.test(root) && !/\.d\.ts$/.test(root) ? [root] : [];
const posix = (p: string) => relative(".", p).split(sep).join("/");

describe("models shown by name (model-label-scan.ts)", () => {
  it("finds a raw model, or a raw backend beside a model, put into shown text, and leaves the helper, conditions, keys and marked lines alone", () => {
    const red = [
      `<span class="muted">{{ run.ai.model }}</span>`,
      "emit({ type: \"status\", text: `改用 ${p.id}${p.model ? ` · ${p.model}` : \"\"}` });",
      `const opts = models.map((m) => ({ value: m.model, label: m.model }));`,
      `<span class="mono" :title="r.model">名字</span>`,
      "const line = `本会话：${thread.settings.model ?? \"默认模型\"}`;",
      `return [model, place].filter(Boolean).join(" · ");`,
      `<td>{{ c.live[0].model }}</td>`,
      // A backend's ID beside its model by name: “codex-cli · GPT 6.2 Sol” says nothing of ACP or CLI.
      `const aiText = (c) => [c.ai.profile, modelLabel(c.ai.model), c.ai.effort].filter(Boolean).join(" · ");`,
      `<p>默认 AI · {{ [roleAi.agent || "跟随全局", modelLabel(roleAi.model)].filter(Boolean).join(" · ") }}</p>`,
      "const t = `当前后端：${profile.id} · ${modelDisplayName(thread.settings.model) || \"默认模型\"}`;",
      // Beside a model the server already named: the backend still goes by its name.
      `const ai = review ? [review.profile_id, review.modelLabel, review.effort].filter(Boolean).join(" · ") : "";`,
      `return [a?.modelLabel ?? a?.backend ?? ""].filter(Boolean).join(" · ");`,
      `const label = [profile.id, modelDisplayName(profile.model) || "默认模型", profile.effort].filter(Boolean).join(" · ");`,
      `const opts = options.map((p) => ({ label: names?.[p.model] ?? p.model }));`,
      // An AI a record keeps as text, “codex-cli · 71110001” (the quality page's writer and checker as they were).
      `<span>{{ a.writerAi || "未记录 AI" }}</span>`,
      "const line = `核对：${row.checker_ai}`;",
      // A run's recorded backend beside its model by name (switch_run_ai's result as it was).
      "const actual = `，本轮实际使用 ${[r.ai.profile, modelDisplayName(r.ai.model), r.ai.effort].filter(Boolean).join(\" · \")}`;",
    ];
    for (const code of red) expect(scanModelIds(code), code).toHaveLength(1);
    // The backend's ID and the model's both raw: each is a finding.
    const both: [string, number][] = [
      [`<p>默认 AI · {{ [form.agent, form.model, form.effort].filter(Boolean).join(" · ") }}</p>`, 1],
      [`const who = (a) => [a.profile, a.model, a.effort].filter(Boolean).join(" · ");`, 1],
      // The long tasks' follow-up AI as it was (src/loops/supervise/long-tasks.ts followAiLabel).
      [`export function followAiLabel(ai: SupervisorAi) {\n  return [ai.profile, ai.model, ai.effort].filter(Boolean).join(" · ");\n}`, 2],
      [`<div>正式运行 · {{ c.run.profile_id ?? "默认" }}{{ c.live[0]?.model ? \` · \${modelLabel(c.live[0].model)}\` : "" }}</div>`, 1],
    ];
    for (const [code, line] of both.slice(0, 3)) expect(scanModelIds(code).map((h) => h.line), code).toEqual([line, line]);
    expect(scanModelIds(both[3][0]).map((h) => h.line)).toEqual([1]);

    const green = [
      `<span class="muted">{{ modelLabel(run.ai.model, run.ai.profile) }}</span>`,
      `<p>默认 AI · {{ aiLine({ profile: form.agent, model: form.model, effort: form.effort }) }}</p>`,
      "emit({ type: \"status\", text: `改用 ${p.id}${p.model ? ` · ${modelLabel(p.model, p.id)}` : \"\"}` });",
      "const t = `${key === \"model\" ? \"模型\" : \"强度\"}`;",
      `<span v-if="recent(n.model)">{{ n.used }}</span>`,
      "const k = `${r.profile}|${r.model ?? \"\"}`; // model-id-ok: 计数用的键",
      `<template v-for="u in list" :key="\`\${u.profile}|\${u.model}\`">x</template>`,
      "const s = `${thread.settings.model || thread.settings.effort ? \"（仅本会话）\" : \"\"}`;",
      `const opts = models.map((m) => ({ value: m.model, label: modelLabel(m.model) }));`,
      `export function followAiLabel(ai: SupervisorAi) {\n  return aiLine(ai);\n}`,
      `const aiText = (c) => (c.ai ? aiLine(c.ai) : "没有可用的后端");`,
      `const s = c.ai.agent ? aiLine({ profile: c.ai.agent, model: c.ai.model, effort: c.ai.effort }) : "";`,
      "const t = `当前后端：${backendLabel(profile.id)} · ${modelDisplayName(thread.settings.model) || \"默认模型\"}`;",
      `const ai = review ? aiLine({ profile: review.profile_id, backendLabel: review.backendLabel, model: review.model, modelLabel: review.modelLabel }) : "";`,
      `return [a?.modelLabel ?? backendLabel(a?.backend) ?? ""].filter(Boolean).join(" · ");`,
      `const opts = options.map((p) => ({ label: names?.[p.model] ?? modelLabel(p.model, p.profile) }));`,
      // The name the response gave it; comparing the kept text is a condition.
      `<span>{{ a.writerAiLabel || "未记录 AI" }}</span><span v-if="a.writerAi && a.writerAi === a.checkerAi">（同一个）</span>`,
      // A backend shown on its own line, with no model beside it, is not this guard's (see below).
      "const t = `后端：${profileId}`;",
      // A backend's ID as a value or a key next to a model is not shown.
      `const opts = models.map((m) => ({ value: \`\${m.profile} · \${m.model}\`, label: aiLine(m) })); // model-id-ok: 筛选值`,
    ];
    for (const code of green) expect(scanModelIds(code), code).toEqual([]);
  });

  it("finds a backend shown on its own where backends are picked, and leaves its name, a lookup and a condition alone", () => {
    const alone = { backendAlone: true };
    const red = [
      // The picker's “follow the default” option and the `/agent` reply as they were.
      "const opts = [{ value: \"\", label: `跟随默认${props.defaultBackend ? `（${props.defaultBackend}）` : \"\"}` }];",
      "if (!id) return `当前：${local.profile ?? \"自动选择\"}`;",
      // A chosen backend no longer listed (AiPickRow.vue as it was).
      "const gone = [{ value: props.modelValue.profile, label: `${props.modelValue.profile}（不在了）` }];",
      // `/status`'s agent session as it was.
      "const s = `可恢复（${profileId ?? \"\"}${actor ? \" / \" + actor : \"\"}）`;",
    ];
    for (const code of red) expect(scanModelIds(code, alone), code).toHaveLength(1);
    // Beside no model, a backend outside these files is not this guard's.
    expect(scanModelIds(red[1])).toEqual([]);
    const green = [
      "const opts = [{ value: \"\", label: `跟随默认${props.defaultBackend ? `（${backendLabel(props.defaultBackend)}）` : \"\"}` }];",
      "if (!id) return `当前：${backendLabel(local.profile) || \"自动选择\"}`;",
      "const backend = computed(() => props.backends.find((b) => b.id === props.modelValue.profile));",
      "const t = `${props.modelValue.profile ? \"已选\" : \"未选\"}`;",
    ];
    for (const code of green) expect(scanModelIds(code, alone), code).toEqual([]);
  });

  it("finds none where models are shown to a person", () => {
    const hits = SCOPE.flatMap(files)
      .filter((f) => !OUTSIDE.some((o) => posix(f).startsWith(o)))
      .flatMap((f) => scanModelIds(readFileSync(f, "utf8"), { backendAlone: BACKEND_ALONE.some((o) => posix(f).startsWith(o)) }).map((h) => `${posix(f)}:${h.line}  ${h.text}`));
    // Show it with modelLabel / aiLine; a line that means the ID (a filter value, a key, the ID beside its
    // name) says so with a `model-id-ok: <why>` comment on it or the line before.
    expect(hits).toEqual([]);
  });
});
