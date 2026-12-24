import { z } from "zod";
import { DECISION_SCENES } from "../asks/decision-scenes.ts";
import { noJudgeActions } from "../modules/manifest.ts";
import { modelTask } from "../modules/host.ts";

/** Agents that can run with an API key (`ai.providers`) instead of the login on this machine. */
export const AI_KEY_BACKENDS = ["claude", "claude-cli", "codex", "codex-cli", "opencode"] as const;
export type KeyBackend = (typeof AI_KEY_BACKENDS)[number];
const aiMinuteLimits = {
  rpm: z.number().int().positive().optional().describe("每分钟最多发出的请求数"),
  tpm: z.number().int().positive().optional().describe("每分钟输入和输出的 token 总数"),
};
const tierModel = z.object({ provider: z.string().min(1), model: z.string().min(1) });
export type ApiFormat = "openai" | "anthropic";
/** The API format each of them speaks: OpenCode either (OpenAI's first). */
export const BACKEND_FORMATS: Record<KeyBackend, ApiFormat[]> = { claude: ["anthropic"], "claude-cli": ["anthropic"], codex: ["openai"], "codex-cli": ["openai"], opencode: ["openai", "anthropic"] };
type ProviderAddr = { url: string; official: boolean };
/** Volcengine Ark's public OpenAI-shaped address (Beijing region). */
export const ARK_BASE = "https://ark.cn-beijing.volces.com/api/v3";
/**
 * Where a provider takes each API format: OpenAI and Anthropic keys their own vendor's (official
 * unless `baseUrl` says otherwise); a third-party (`openai-compatible`) key its OpenAI-shaped
 * `baseUrl` and, when known, its Anthropic-shaped `anthropicUrl`. Other kinds run no backend.
 */
export function providerFormats(pr: { kind: string; baseUrl?: string; anthropicUrl?: string }): Partial<Record<ApiFormat, ProviderAddr>> {
  const trim = (u: string) => u.replace(/\/+$/, "");
  if (pr.kind === "openai") return { openai: { url: trim(pr.baseUrl ?? "https://api.openai.com/v1"), official: !pr.baseUrl } };
  if (pr.kind === "anthropic") return { anthropic: { url: trim(pr.baseUrl ?? "https://api.anthropic.com"), official: !pr.baseUrl } };
  // Ark: the Anthropic-shaped API sits beside the OpenAI one (…/api/v3 → …/api/compatible).
  if (pr.kind === "ark") {
    const openai = trim(pr.baseUrl ?? ARK_BASE);
    // Not a vendor's own API even at its default address: Codex and Claude Code go there as to any third party.
    return { openai: { url: openai, official: false }, anthropic: { url: trim(pr.anthropicUrl ?? openai.replace(/\/v3$/, "/compatible")), official: false } };
  }
  if (pr.kind === "openai-compatible") return { ...(pr.baseUrl ? { openai: { url: trim(pr.baseUrl), official: false } } : {}), ...(pr.anthropicUrl ? { anthropic: { url: trim(pr.anthropicUrl), official: false } } : {}) };
  return {};
}
/** The backends a provider's key can run: those speaking a format it has an address for. */
export function keyBackendsOf(pr: { kind: string; baseUrl?: string; anthropicUrl?: string }): KeyBackend[] {
  const formats = providerFormats(pr);
  return AI_KEY_BACKENDS.filter((b) => BACKEND_FORMATS[b].some((f) => formats[f]));
}

export const providersFields = {
  /**
   * Models omem calls itself over HTTP, besides the agents (docs/v2/kernel/ai-models.md): API-key providers
   * (keys in secrets/ai-keys.json, never here) and what each category uses. A provider of kind openai
   * or anthropic can also run Codex / Claude Code with its key as separate backends (`backends`).
   */
  ai: z
    .object({
      providers: z.array(z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
        name: z.string().trim().max(40).default(""),
        /**
         * typesafe: Jev (TypeSafe's own API); openrouter: OpenRouter (Jev and others); cloudflare: Workers AI
         * (the Clef decision models, Jev-shaped); ark: Volcengine Ark (火山方舟), OpenAI- and Anthropic-shaped
         * at known places, its own error codes; openai-compatible: any other OpenAI-shaped API.
         */
        kind: z.enum(["openai", "anthropic", "typesafe", "openrouter", "cloudflare", "ark", "openai-compatible"]),
        baseUrl: z.string().url().optional(),
        /** openai-compatible: the same service's Anthropic-shaped address (Claude Code goes there), when it has one. */
        anthropicUrl: z.string().url().optional(),
        /**
         * Third parties: the models the backends made from this key may run on, the first the default
         * (model names or endpoint IDs). Empty: every model the key's listing names that suits the
         * backend's API format. `model` is the single one older settings named.
         */
        models: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
        model: z.string().trim().max(200).optional(),
        limits: z.object({
          ...aiMinuteLimits,
          models: z.record(z.string().min(1).max(200), z.object(aiMinuteLimits).strict()).optional()
            .describe("按请求中的模型名或接入点 ID 覆盖 RPM / TPM，未填的字段继承上面的值"),
          /**
           * Background work (no one waiting on the answer): how long one request may wait in the minute
           * queue and keep retrying after the provider refuses it, before omem passes the refusal on.
           * Unset: 30 minutes. Answers wait at most 90 seconds and then move to another AI.
           */
          backgroundWaitMinutes: z.number().int().min(1).max(720).optional()
            .describe("后台任务按限额排队、被拒后重试的最长分钟数，不填为 30"),
        }).strict().optional(),
        /** cloudflare: the account whose Workers AI is called (not secret; the API token is the key). */
        accountId: z.string().trim().regex(/^[0-9a-f]{32}$/i, "Cloudflare 账号 ID 是 32 位十六进制").optional(),
        backends: z.array(z.enum(AI_KEY_BACKENDS)).default([]),
      })).max(20).default([]),
      /** Voice: question-page voice input and live conversation, plugin pages' voice (the English plugin's speaking practice). live = GPT-Live, realtime = Realtime API. */
      voice: z.object({
        provider: z.string().default(""),
        api: z.enum(["live", "realtime"]).default("live"),
        model: z.string().default(""),
        voice: z.string().default(""),
        /** Speech to text for the voice input box (`/audio/transcriptions`). */
        transcribeModel: z.string().default(""),
        /** GPT-Live hands reasoning and tools to this Responses model (its `delegation`); Realtime calls tools itself. */
        delegateModel: z.string().default(""),
      }).default(() => ({ provider: "", api: "live" as const, model: "", voice: "", transcribeModel: "", delegateModel: "" })),
      /**
       * Decision model: bounded judgments (one of a few options, yes/no, a score) with probabilities.
       * provider "startlux" is the local judge (`guard`). Where a decision is wanted and this is not
       * configured or fails, `fallback` "general" asks a general model (the role's agent) instead.
       *
       * Several may be named: `provider` / `model` is the first, `others` the rest. `pick: fixed`
       * (the default) asks the first usable one in that order; `random` asks any usable one, so no
       * single provider's limits or habits decide everything. Either way one that is not usable, or
       * fails, is passed over and the next is asked (core/decision.ts).
       */
      decision: z.object({
        provider: z.string().default(""),
        model: z.string().default(""),
        others: z.array(z.object({ provider: z.string().min(1), model: z.string().default("") })).max(8).optional(),
        pick: z.enum(["fixed", "random"]).optional(),
        tiers: z.record(z.string().min(1), z.object({
          models: z.array(tierModel).min(1),
          agree: z.enum(["all", "majority", "any"]).default("all"),
          shadow: z.array(tierModel).optional(),
        })).optional(),
        routes: z.record(z.string().min(1), z.array(z.string().min(1)).min(1)).optional(),
        fallback: z.enum(["general", "none"]).default("general"),
        tasks: z.record(
          z.string().refine(id => modelTask(id)?.onNoJudge !== undefined, "任务未登记轻判不可用时的做法"),
          z.object({ onNoJudge: z.enum(noJudgeActions) }),
        ).optional(),
        routeMinGap: z.number().min(0).max(1).optional(),
        thresholds: z.object({
          route: z.number().min(0.5).max(0.99).default(DECISION_SCENES.route.default),
          heartbeat: z.number().min(0.5).max(0.99).default(DECISION_SCENES.heartbeat.default),
          watch: z.number().min(0.5).max(0.99).default(DECISION_SCENES.watch.default),
          follow: z.number().min(0.5).max(0.99).default(DECISION_SCENES.follow.default),
          meeting: z.number().min(0.5).max(0.99).default(DECISION_SCENES.meeting.default),
          triage: z.number().min(0.5).max(0.99).default(DECISION_SCENES.triage.default),
          progress: z.number().min(0.5).max(0.99).default(DECISION_SCENES.progress.default),
          item: z.number().min(0.5).max(0.99).default(DECISION_SCENES.item.default),
          "step-ask": z.number().min(0.5).max(0.99).default(DECISION_SCENES["step-ask"].default),
          "meeting-outcomes": z.number().min(0.5).max(0.99).default(DECISION_SCENES["meeting-outcomes"].default),
          firstlook: z.number().min(0.5).max(0.99).default(DECISION_SCENES.firstlook.default),
          "notify-known": z.number().min(0.5).max(0.99).default(DECISION_SCENES["notify-known"].default),
          "request-tier": z.number().min(0.5).max(0.99).default(DECISION_SCENES["request-tier"].default),
          "wiki-exam": z.number().min(0.5).max(0.99).default(DECISION_SCENES["wiki-exam"].default),
          "flow-blocker": z.number().min(0.5).max(0.99).default(DECISION_SCENES["flow-blocker"].default),
          "output-check": z.number().min(0.5).max(0.99).default(DECISION_SCENES["output-check"].default),
          "ingest-kind": z.number().min(0.5).max(0.99).default(DECISION_SCENES["ingest-kind"].default),
          situation: z.number().min(0.5).max(0.99).default(DECISION_SCENES.situation.default),
          // An older config may still carry "item-place" (the host's own search for an item's chats, now 整理's
          // call): unknown keys are dropped here, so it loads; its old rows in `decisions` stay as they are.
        }).optional(),
        /** The guest gatekeeper (lark-guest.ts) asks the decision model first. */
        gatekeeper: z.boolean().default(true),
      }).default(() => ({ provider: "", model: "", fallback: "general" as const, gatekeeper: true })),
      image: z.object({
        provider: z.string().default(""),
        model: z.string().default(""),
        size: z.string().default(""),
        quality: z.string().default(""),
      }).default(() => ({ provider: "", model: "", size: "", quality: "" })),
    }).superRefine(({ providers, decision }, ctx) => {
      for (const [name, tier] of Object.entries(decision.tiers ?? {})) {
        for (const group of ["models", "shadow"] as const) {
          tier[group]?.forEach(({ provider }, i) => {
            if (!providers.some(p => p.id === provider))
              ctx.addIssue({ code: "custom", path: ["decision", "tiers", name, group, i, "provider"], message: `决策级 ${name} 的接入点 ${provider} 未配置` });
          });
        }
      }
      for (const [task, route] of Object.entries(decision.routes ?? {})) {
        route.forEach((name, i) => {
          if (!Object.hasOwn(decision.tiers ?? {}, name))
            ctx.addIssue({ code: "custom", path: ["decision", "routes", task, i], message: `任务 ${task} 引用的决策级 ${name} 未配置` });
        });
      }
      for (const task of ["watch", "situation", "follow", "meeting"]) {
        if (decision.tasks?.[task]?.onNoJudge === "hold")
          ctx.addIssue({ code: "custom", path: ["decision", "tasks", task, "onNoJudge"], message: `任务 ${task} 没有待判队列，不能选 hold，请选 run 或 skip` });
      }
      if (decision.tasks?.["ingest-precheck"]?.onNoJudge === "skip")
        ctx.addIssue({ code: "custom", path: ["decision", "tasks", "ingest-precheck", "onNoJudge"], message: "精读轻判不能选 skip，没判过的消息会漏读，请选 hold 或 run" });
    })
    .default(() => ({ providers: [], voice: { provider: "", api: "live" as const, model: "", voice: "", transcribeModel: "", delegateModel: "" }, decision: { provider: "", model: "", fallback: "general" as const, gatekeeper: true }, image: { provider: "", model: "", size: "", quality: "" } })),
  /** Optional prompt-injection flagging with a local judge (StartLux-Decision). Flags only, never blocks. */
  guard: z
    .object({
      provider: z.enum(["none", "startlux"]).default("none"),
      /** Directory with the StartLux-Decision GGUF repo (weights + startlux_decision/); omem starts and stops the judge itself. */
      modelDir: z.string().optional(),
      /** Use a judge server you run yourself (…/v1/systemone) instead of the one omem starts. */
      url: z.string().optional(),
      /** Stop the judge after this long without requests. */
      idleMs: z.number().int().min(10_000).default(180_000),
      threshold: z.number().min(0).max(1).default(0.6),
      /** Source kinds written by other people that get checked. */
      kinds: z.array(z.string()).default(["chat", "web", "doc"]),
      maxChars: z.number().int().min(200).default(1200),
      timeoutMs: z.number().int().default(60_000),
    })
    .default({ provider: "none", idleMs: 180_000, threshold: 0.6, kinds: ["chat", "web", "doc"], maxChars: 1200, timeoutMs: 60_000 }),
};
