import { seqMap } from "../../core/seq.ts";
import { spawnSync } from "node:child_process";
import { checkbox, confirm, input, select } from "@inquirer/prompts";
import { acpCatalog, catalogProfile, fetchRegistry, installHint, installRegistryBinary, npxProfile, platformKey, registryOptions, type CatalogEntry, type RegistryAgent } from "../../kernel/agent/backends/catalog.ts";
import { commandExists } from "../../kernel/agent/host/spawn.ts";
import { doubaoTokenExists } from "../../adapters/backends/doubao/doubao.ts";
import { builtinProfiles, roleNames, type AgentProfile, type Config } from "../../core/config.ts";
import { out } from "./output.ts";
import { aiLine, modelLabel } from "../../kernel/agent/ai/model-names.ts";

// ---- agents ---------------------------------------------------------------
const QUICK_ROLES = ["assistant", "ingest", "heartbeat", "summarizer", "brief", "curator", "memory-organizer", "skill-organizer", "item-follow"];

export async function setupAgentsSection(config: Config, home: string) {
  const profileMap = () => {
    const m = new Map(builtinProfiles.map((p) => [p.id, p]));
    for (const p of config.agents.profiles) m.set(p.id, p);
    return m;
  };
  const listAll = () =>
    [...profileMap().values()].map((p) => ({ ...p, installed: p.transport === "doubao" ? doubaoTokenExists(home) : commandExists(p.command) }));
  let list = listAll();
  out("\nAgent 后端（已安装）：");
  for (const p of list.filter((p) => p.installed)) out(`  ✓ ${p.id.padEnd(11)} ${p.name ?? ""}${p.model ? ` · ${await modelLabel(p.model, p.id)}` : ""}${p.effort ? `/${p.effort}` : ""}`);
  const missing = list.filter((p) => !p.installed);
  if (missing.length) out(`  未安装：${missing.map((p) => p.id).join("、")}（任何支持 ACP 的 Agent 都能用，下一步可以安装或从 ACP 注册表添加）`);
  if (await confirm({ message: "添加或安装其他 Agent？（Gemini、Copilot、Qwen、Cursor、OpenCode、Kimi、goose、CodeBuddy… 或 ACP 注册表里的任意一个）", default: !list.some((p) => p.installed) })) {
    await addAgentsInteractive(config, home);
    list = listAll();
  }
  if (!list.some((p) => p.installed)) {
    out("  还没有可用的 Agent。推荐：npm i -g @agentclientprotocol/codex-acp（并登录 codex），或 npm i -g @agentclientprotocol/claude-agent-acp（并登录 claude）。");
    return false;
  }
  const profiles = profileMap();
  const installed = list.filter((p) => p.installed);
  const pick = async (message: string, def?: string) =>
    select({ message, choices: [...await seqMap(installed, async (p) => ({ value: p.id, name: await aiLine({ profile: p.id, model: p.model }) })), { value: "", name: "跟随默认" }], default: def ?? "" });
  const def = await select({ message: "默认 Agent", choices: installed.map((p) => ({ value: p.id, name: `${p.id} · ${p.name ?? p.command}` })), default: installed.some((p) => p.id === config.agents.default) ? config.agents.default : installed[0].id });
  config.agents.default = def;
  if (await confirm({ message: "按任务分开指定？（日常问答与整理用快的，Wiki、编码、评审、做梦用强的）", default: false })) {
    const quickRoles = QUICK_ROLES.filter(r => roleNames.some(name => name === r));
    const deepRoles = roleNames.filter(r => !QUICK_ROLES.includes(r));
    const quick = await pick(`日常（${quickRoles.join("、")}）`, config.agents.roles.assistant);
    const deep = await pick(`深度（${deepRoles.join("、")}）`, config.agents.roles["wiki-writer"]);
    for (const r of quickRoles) quick ? (config.agents.roles[r] = quick) : delete config.agents.roles[r];
    for (const r of deepRoles) deep ? (config.agents.roles[r] = deep) : delete config.agents.roles[r];
  }
  if (await confirm({ message: "修改某个后端的模型或 effort？", default: false })) {
    const id = await select({ message: "哪个", choices: installed.map((p) => ({ value: p.id, name: p.id })) });
    const base = profiles.get(id)!;
    const model = await input({ message: "模型（留空用 Agent 自己的默认；可在网页设置里“检测模型”看可选值）", default: base.model ?? "" });
    const effort = await input({ message: "effort（low / medium / high，留空用默认）", default: base.effort ?? "" });
    const next: AgentProfile = { ...base, model: model || undefined, effort: effort || undefined };
    saveProfile(config, next);
  }
  return true;
}

function saveProfile(config: Config, p: AgentProfile) {
  config.agents.profiles = [...config.agents.profiles.filter((x) => x.id !== p.id), p];
}

/** Pick agents from the built-in catalog or the ACP registry and make them runnable. */
async function addAgentsInteractive(config: Config, home: string) {
  let registry: RegistryAgent[] = [];
  try {
    registry = await fetchRegistry();
  } catch (e) {
    out(`  读取 ACP 注册表失败（${(e as Error).message}），只列内置目录。`);
  }
  const configured = new Set(config.agents.profiles.map((p) => p.id));
  const choices = [
    ...acpCatalog
      .filter((e) => !commandExists(e.command) && !configured.has(e.id))
      .map((e) => ({ value: `catalog:${e.id}`, name: `${e.name.padEnd(20)} ${installHint(e) || "（需要自行安装）"}` })),
    ...registry
      .filter((a) => !acpCatalog.some((e) => e.id === a.id || registryAlias(a.id) === e.id) && !configured.has(a.id))
      .map((a) => ({ value: `registry:${a.id}`, name: `${a.name.padEnd(20)} 注册表 v${a.version}${a.description ? " · " + a.description.slice(0, 50) : ""}` })),
  ];
  if (!choices.length) return out("  目录里的 Agent 都已可用。");
  const picked = await checkbox({ message: "选择要添加的 Agent（空格勾选）", choices, pageSize: 20 });
  for (const key of picked) {
    const [kind, id] = key.split(":");
    try {
      const p = kind === "catalog" ? await addCatalogAgent(acpCatalog.find((e) => e.id === id)!, config) : await addRegistryAgent(registry.find((a) => a.id === id)!, config, home);
      if (p) out(`  ✓ ${p.id} → ${p.command} ${p.args.join(" ")}`);
    } catch (e) {
      out(`  ✗ ${id}：${(e as Error).message}`);
    }
  }
  out("  多数 Agent 第一次用前要在终端里登录一次（直接运行它的命令，按提示登录）。");
}

/** Registry ids that the built-in catalog already covers under another id. */
export function registryAlias(id: string) {
  return ({ "claude-acp": "claude", "codex-acp": "codex", "github-copilot-cli": "copilot", "qwen-code": "qwen", "codebuddy-code": "codebuddy", "factory-droid": "droid", "grok-build": "grok", "minimax-code": "minimax", "amp-acp": "amp", "mistral-vibe": "vibe", "pi-acp": "pi", "kimi-code": "kimi", "glm-acp-agent": "glm" } as Record<string, string>)[id];
}

async function addCatalogAgent(e: CatalogEntry, config: Config): Promise<AgentProfile | null> {
  if (!e.npm) {
    out(`  ${e.name}：${e.install ?? "请按官方说明安装"}，装好后会被自动识别。`);
    return null;
  }
  const how = await select({
    message: `${e.name} 怎么运行`,
    choices: [
      { value: "global", name: `现在全局安装（npm i -g ${e.npm}）` },
      { value: "npx", name: "用 npx 运行，不安装（每次启动稍慢）", disabled: !commandExists("npx") && "没有 npx" },
      { value: "skip", name: "跳过" },
    ],
  });
  if (how === "skip") return null;
  if (how === "npx") {
    const p = npxProfile(e);
    saveProfile(config, p);
    return p;
  }
  const r = spawnSync("npm", ["i", "-g", e.npm], { stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) throw new Error("npm 安装失败");
  return catalogProfile(e);
}

export async function addRegistryAgent(agent: RegistryAgent, config: Config, home: string, prefer?: "npx" | "uvx" | "binary"): Promise<AgentProfile> {
  const opts = registryOptions(agent).filter((o) => o.available && (!prefer || o.kind === prefer));
  if (!opts.length) throw new Error(`没有适合本机（${platformKey()}）的运行方式${prefer ? `（${prefer}）` : ""}`);
  const o = opts[0];
  const p = o.kind === "binary" ? await installRegistryBinary(agent, o.target, home, (s) => out(`  ${s}`)) : o.profile;
  saveProfile(config, p);
  return p;
}
