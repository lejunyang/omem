import { seqMap } from "../../../core/seq.ts";
import { readFileSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { fileAt } from "../../../core/git.ts";
import { HttpError } from "../../../core/util.ts";
import { backendAvailable } from "../../../kernel/agent/backends/availability.ts";
import { roleSourceText } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { judgeChoice, REPLAY_TOOLS } from "../replay.ts";
import { resolveRunProfile, roleFromText } from "../../../kernel/agent/run/runner.ts";
import { readSkill } from "../../../kernel/agent/prompt/specs.ts";
import { toolList } from "../../../agents/tools.ts";
import { evalPairingSchema, type EvalPairing } from "./pairing.ts";

export type EvalAI = { profile: string; model?: string; effort?: string };
export type EvalSkill = { name: string; mode: "add" | "off"; rev?: string; text?: string };
export type EvalConfig = {
  key: string;
  label: string;
  /** The backend, model and effort; the main assistant's current ones when left out. */
  ai?: EvalAI;
  /** Another version of the assistant's instructions: a commit of the owner's copy, the package's own, or a text. */
  role?: { rev?: string; source?: boolean; text?: string };
  /** `add`: its text (at `rev`, or as it is now) goes with the task; `off`: the arm runs without it. A version of a skill in use is both: `off` and `add` with `rev`. */
  skills?: EvalSkill[];
  /** A few lines added to the task. */
  note?: string;
  pairing?: EvalPairing;
};

export const ARM_MINUTES = 30;
export const MAX_CONFIGS = 4;
export const MAX_CASES = 200;
const KEYS = ["A", "B", "C", "D"];

/**
 * Tools an arm is not offered. The first row reads runs and conversations (the original answer, the
 * owner's correction); the rest act or ask rather than look something up, and are not marked as
 * writes. Anything else that is not a library read is answered from the recording whatever it is,
 * so a name missing here is never carried out — it only shows up as a call with no data.
 */
export const NEVER = new Set([
  "list_runs", "read_run", "list_conversations", "read_conversation", "wait_answer",
  "ask_user", "suggest_next", "show", "stay_quiet", "act_as", "run_agent", "ask_agent", "save_agent", "save_skill",
]);

/** What an arm may call: the library reads (done live), and every other tool that only reads (answered from the recording). */
export function evalTools() {
  return [...REPLAY_TOOLS, ...toolList().filter((t) => !t.write && !NEVER.has(t.name) && !REPLAY_TOOLS.includes(t.name)).map((t) => t.name)];
}

// ------------------------------------------------------------------ configurations

/**
 * A configuration as the command line writes it: fields separated by `;`.
 * `ai=<后端>[,<模型>[,<档位>]]` · `role=source` | `role=@<提交>` | `role=file:<路径>` ·
 * `skill=+<名字>[@<提交>]`（随任务给它）| `skill=-<名字>`（不带它）| `skill=<名字>@<提交>`（换成那一版）·
 * `pairing=off|scout` · `pair-ai=<帮查后端>[,<模型>[,<档位>]]` · `note=<补充说明>` · `label=<名字>`.
 */
export function parseConfig(text: string): Omit<EvalConfig, "key"> {
  const out: Omit<EvalConfig, "key"> = { label: "" };
  let scoutAI: EvalAI | undefined;
  for (const part of text.split(";").map((p) => p.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq < 1) throw new HttpError(400, `配置写法不对：${part}（要写成 名字=值）`);
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "label") out.label = v;
    else if (k === "note") out.note = v;
    else if (k === "ai") {
      const [profile, model, effort] = v.split(",").map((x) => x.trim());
      if (!profile) throw new HttpError(400, "ai= 后面要写后端 id");
      out.ai = { profile, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    } else if (k === "pairing") {
      if (v !== "off" && v !== "scout") throw new HttpError(400, "pairing= 后面写 off 或 scout");
      out.pairing = { mode: v };
    } else if (k === "pair-ai") {
      const [profile, model, effort] = v.split(",").map(x => x.trim());
      if (!profile) throw new HttpError(400, "pair-ai= 后面要写后端 id");
      scoutAI = { profile, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    } else if (k === "role") {
      if (v === "source") out.role = { source: true };
      else if (v.startsWith("@")) out.role = { rev: v.slice(1) };
      else if (v.startsWith("file:")) out.role = { text: readFileSync(v.slice(5), "utf8") };
      else throw new HttpError(400, "role= 后面写 source、@<提交> 或 file:<路径>");
    } else if (k === "skill") {
      const m = /^([+-]?)([^@]+)(?:@(.+))?$/.exec(v);
      if (!m) throw new HttpError(400, `skill= 写法不对：${v}`);
      const [, sign, name, rev] = m;
      out.skills ??= [];
      if (sign === "-") out.skills.push({ name: name.trim(), mode: "off" });
      else {
        if (!sign && rev) out.skills.push({ name: name.trim(), mode: "off" });
        out.skills.push({ name: name.trim(), mode: "add", ...(rev ? { rev } : {}) });
      }
    } else throw new HttpError(400, `不认识的配置项：${k}（可用 ai、role、skill、note、label、pairing、pair-ai）`);
  }
  if (scoutAI) {
    if (out.pairing?.mode === "off") throw new HttpError(400, "pair-ai 只用于 pairing=scout");
    out.pairing = { mode: "scout", ai: scoutAI };
  }
  return out;
}

const aiLabel = (a: EvalAI) => [a.profile, a.model, a.effort].filter(Boolean).join(" · ");

/** The configurations as they will run: keys A, B…, the AI, role text and skill texts resolved now, so every case of the evaluation gets the same. */
export async function resolveConfigs(app: App, input: Omit<EvalConfig, "key">[], userId: string): Promise<EvalConfig[]> {
  if (!input.length) input = [{ label: "" }];
  if (input.length > MAX_CONFIGS) throw new HttpError(400, `一次评测最多 ${MAX_CONFIGS} 个配置`);
  return seqMap(input, async (c, i) => {
    const parsedPair = c.pairing && evalPairingSchema.safeParse(c.pairing);
    if (parsedPair && !parsedPair.success) throw new HttpError(400, "pairing 要选 off 或 scout；scout 可另指定 ai");
    const pairing = parsedPair?.success ? parsedPair.data : undefined;
    if (pairing?.mode === "scout" && pairing.ai) {
      const p = allProfiles(app.config).find(x => x.id === pairing.ai!.profile);
      if (!p) throw new HttpError(400, `没有这个帮查后端：${pairing.ai.profile}`);
      if (!await backendAvailable(p, app.home, app, userId)) throw new HttpError(400, `帮查后端 ${pairing.ai.profile} 现在不可用`);
    }
    let ai = c.ai;
    if (ai) {
      const p = allProfiles(app.config).find((x) => x.id === ai!.profile);
      if (!p) throw new HttpError(400, `没有这个后端：${ai.profile}`);
      if (!await backendAvailable(p, app.home, app, userId)) throw new HttpError(400, `后端 ${ai.profile} 现在不可用`);
    } else {
      const p = await resolveRunProfile(app, { userId, actor: { role: "assistant" } });
      ai = { profile: p.id, ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}) };
    }
    let role = c.role;
    if (role && !role.text) {
      const text = role.source ? roleSourceText("assistant") : role.rev ? fileAt(app.libraryDir, role.rev, "_roles/assistant.md") : null;
      if (!text) throw new HttpError(400, role.rev ? `提交 ${role.rev} 里没有主助手的自定义说明（library/_roles/assistant.md）` : "role 要给 source、提交或正文");
      role = { ...role, text };
    }
    if (role?.text) roleFromText("assistant", role.text, app);
    const skills = (c.skills ?? []).map((s) => {
      if (s.mode === "off" || s.text) return s;
      const text = s.rev ? fileAt(app.libraryDir, s.rev, `_skills/${s.name}/SKILL.md`)?.replace(/^---\n[\s\S]*?\n---\n/, "") : readSkill(app, s.name).body;
      if (!text) throw new HttpError(400, `提交 ${s.rev} 里没有技能 ${s.name}`);
      return { ...s, text };
    });
    const parts = [
      c.ai ? aiLabel(ai) : "",
      role ? (role.source ? "源码版说明" : role.rev ? `说明 @${role.rev.slice(0, 7)}` : "另一版说明") : "",
      ...skills.filter((s) => s.mode === "add").map((s) => `+${s.name}${s.rev ? `@${s.rev.slice(0, 7)}` : ""}`),
      ...skills.filter((s) => s.mode === "off" && !skills.some((x) => x.mode === "add" && x.name === s.name)).map((s) => `-${s.name}`),
      c.note ? "补充说明" : "",
      pairing ? pairing.mode === "off" ? "Pair 关闭" : `帮查${pairing.ai ? `（${aiLabel(pairing.ai)}）` : ""}` : "",
    ].filter(Boolean);
    return { ...(pairing ? { pairing } : {}), key: KEYS[i], label: c.label?.trim() || parts.join("，") || `现在的设置（${aiLabel(ai)}）`, ai, ...(role ? { role } : {}), ...(skills.length ? { skills } : {}), ...(c.note?.trim() ? { note: c.note.trim() } : {}) };
  });
}

/** What a configuration adds to the task: the skills given with it and its note. */
export function configNote(cfg: EvalConfig) {
  return [
    "这次重答优先用外部查询的录像。“实时查询”可能查到提问之后的数据，引用时请说明。看到“当时没有这份数据”就不要重试，缺了什么如实说明。",
    ...(cfg.skills ?? []).filter((s) => s.mode === "add" && s.text).map((s) => `这次多给你一份做法（技能「${s.name}」）。适用就照着做，不适用就忽略：\n\n${s.text!.slice(0, 6000)}`),
    cfg.note ?? "",
  ].filter(Boolean).join("\n\n");
}

// ------------------------------------------------------------------ the judge
export const EVAL_JUDGE_NOT_CHOSEN = "先给评判选模型：在 Agent 页打开内置角色 eval-judge（或夜间复盘用的 replay-judge）设置默认 AI，评测用它来打分。";

/** Who scores: eval-judge's own AI when the owner chose one, else the one chosen for replay-judge. */
export async function evalJudge(app: App): Promise<{ profile?: AgentProfile; error?: string }> {
  const own = await judgeChoice(app, "eval-judge");
  const j = own.chosen ? own : await judgeChoice(app);
  if (!j.chosen) return { error: EVAL_JUDGE_NOT_CHOSEN };
  return j.error || !j.profile ? { error: j.error ?? EVAL_JUDGE_NOT_CHOSEN } : { profile: j.profile };
}
