import { seqMap } from "../../../core/seq.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { readSettingSecrets } from "./setting-secrets.ts";
import { readWebKeys } from "../../../adapters/web-search/keys.ts";
import { readKeys } from "../../agent/ai/ai-keys.ts";
import { HttpError } from "../../../core/util.ts";
import { findSpace, getSpace, listSpaces } from "../../../core/spaces.ts";
import { listAgentSpecs, listSkills, readAgentSpec, readRaw, readSkill, splitFrontmatter } from "../../agent/prompt/specs.ts";
import { expandTools } from "../../../agents/tool-help.ts";
import { listMcpServers } from "../../agent/mcp-servers.ts";
import { getRule, listRules } from "../../../loops/rules/store.ts";
import { ruleInputSchema } from "../../../loops/rules/types.ts";
import { listFlows, readFlow } from "../../../loops/flows/definitions.ts";
import { builtinPluginsDir, dataPluginsDir, manifestSchema, modulePluginDirs } from "./registry.ts";
import { portableRule } from "./catalog/contributions.ts";
import { answerKinds, libraryAnswer, listAnswers, type AnswerKind } from "../../agent/answer/files.ts";
import { exportPackOutline } from "./catalog/pack-files.ts";
import { PRESET_FILE, sceneIdSchema, sceneIdsSchema } from "./manifest.ts";
import { sceneFiles, type PresetLookup } from "./scenario-metadata.ts";

export const packSchema = z.object({
  id: z.string(), name: z.string().trim().min(1), description: z.string().default(""),
  agents: z.array(z.string()).default([]), skills: z.array(z.string()).default([]), rules: z.array(z.string()).default([]), mcp: z.array(z.string()).default([]),
  spaces: z.array(z.string()).default([]), flows: z.array(z.string()).default([]),
  /** `audiences/<id>`、`templates/<id>`：知识库里的回答方式。 */
  answers: z.array(z.string().regex(/^(audiences|templates)\/[a-z0-9-]+$/)).default([]),
  /** 空间 id：把它的收录提纲打成一套。 */
  outlines: z.array(z.string()).default([]),
  out: z.string().optional(), allow: z.array(z.string()).default([]),
  presetId: sceneIdSchema.optional(), requireModules: sceneIdsSchema.default([]), requireContext: sceneIdsSchema.default([]),
});
export type PackInput = z.input<typeof packSchema>;

/** Resolve the existing parent too: an output path through a junction must not reach live plugins. */
function canonical(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(canonical(parent), path.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
}
const within = (parent: string, child: string) => { const rel = relative(parent, child); return !rel || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)); };

/** Copy bytes, reject links, and collect everything before writing anything. */
function collectTree(dir: string, prefix: string, files: Map<string, Buffer>) {
  if (lstatSync(dir).isSymbolicLink()) throw new HttpError(400, `不打包符号链接：${prefix}`);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name), name = `${prefix}/${e.name}`;
    if (e.isSymbolicLink()) throw new HttpError(400, `不打包符号链接：${name}`);
    if (e.isDirectory()) collectTree(path, name, files);
    else if (e.isFile()) files.set(name, readFileSync(path));
  }
}

/** Keys can contain a JSON map (MCP headers/env): scan its individual values too, without printing any. */
function secretValues(app: App) {
  const values = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && v) {
      // A value this short is no key, and would match ordinary text everywhere.
      if (v.length >= 8) values.add(v);
      try { const parsed: unknown = JSON.parse(v); if (parsed && typeof parsed === "object") add(parsed); } catch { /* ordinary key */ }
    } else if (v && typeof v === "object") Object.values(v).forEach(add);
  };
  Object.values(readKeys(app.home)).forEach(add);
  Object.values(readWebKeys(app.home)).forEach(add);
  for (const record of Object.values(readSettingSecrets(app.home)))
    for (const value of Object.values(record)) add(value);
  return [...values];
}

/** 个人和代码仓库空间的东西不随场景包走。 */
async function packableSpace(app: App, id: string) {
  const s = await getSpace(app, id);
  if (s.kind === "personal" || s.id === "personal") throw new HttpError(400, `个人空间不能打包：${s.name}`);
  if (s.kind === "repo" || s.rootPath) throw new HttpError(400, `代码仓库空间不能打包：${s.name}`);
  if (s.kind !== "project" && s.kind !== "topic" && s.kind !== "learning") throw new HttpError(400, `这种空间不能打包：${s.name}`);
  return s;
}

export async function packChoices(app: App) {
  const spaces = (await listSpaces(app)).filter((s) => ["project", "topic", "learning"].includes(s.kind) && !s.rootPath).map((s) => ({ id: s.id, name: s.name }));
  const answerLabel = (kind: AnswerKind, file: object) => kind === "audiences" ? "给谁看" : "for" in file && file.for === "document" ? "文档模板" : "消息模板";
  return { answers: answerKinds.flatMap((kind) => listAnswers(app, kind).filter((a) => a.origin !== "builtin").map((a) => ({ id: `${kind}/${a.id}`, name: `${answerLabel(kind, a)}：${a.name}` }))),
    outlines: spaces.filter((s) => exportPackOutline(app, s.id).length), agents: listAgentSpecs(app).map((a) => ({ id: a.name, name: a.name })),
    spaces,
    skills: listSkills(app).map((s) => ({ id: s.name, name: s.name })),
    rules: (await listRules(app)).filter((r) => !r.temporary).map((r) => ({ id: r.id, name: r.name })),
    flows: listFlows(app).filter((f) => f.definition).map((f) => ({ id: f.id, name: f.definition!.name })),
    mcp: listMcpServers(app).map((s) => ({ id: s.name, name: s.name })) };
}

/** A code-free plugin; no MCP secret value is ever read into its manifest. */
export async function packPlugin(app: App, input: PackInput, presetExists?: PresetLookup) {
  const o = packSchema.parse(input);
  // Validate the id before it is used in any filesystem path.
  manifestSchema.parse({ id: o.id, name: o.name });
  const scenario = sceneFiles(o, presetExists);
  const dir = resolve(o.out ?? join(app.home, "plugins-out", o.id));
  const target = canonical(dir);
  for (const live of [builtinPluginsDir(), ...modulePluginDirs().values(), resolve("plugins"), dataPluginsDir(app)]) {
    const root = canonical(resolve(live));
    if (within(root, target) || within(target, root)) throw new HttpError(400, "输出目录不能是仓库或正在使用的 plugins/，也不能包含它");
  }
  if (existsSync(dir)) throw new HttpError(409, "输出目录已存在，请换一个目录");
  const files = new Map<string, Buffer>(), warnings: string[] = [], tools = new Set<string>();
  const agents = [...new Set(o.agents)], skills = [...new Set(o.skills)], rules = [...new Set(o.rules)], mcp = [...new Set(o.mcp)];
  const spaceIds = new Set(o.spaces);
  const spaceName = async (id: string) => { const s = await findSpace(app, id); return s ? `${s.name}（${s.id}）` : id; };
  const spaces = await seqMap([...spaceIds], async (id) => {
    const s = await packableSpace(app, id);
    const mounted = Array.isArray(s.settings.skills) ? s.settings.skills.filter((n): n is string => typeof n === "string") : [];
    for (const skill of mounted) if (!skills.includes(skill)) warnings.push(`空间 ${await spaceName(id)} 的技能 ${skill} 未打包`);
    // Only shape: never copy settings, directories, membership or any space content.
    return { id: s.id, name: s.name, kind: s.kind, description: s.description, skills: mounted.filter((n) => skills.includes(n)) };
  });
  const definitions: Record<string, unknown> = {};
  for (const name of agents) {
    const raw = readRaw(app, "agent", name), { meta, body } = splitFrontmatter(raw);
    delete meta.plugin;
    if (typeof meta.space === "string" && !spaceIds.has(meta.space)) warnings.push(`档案 ${name} 引用了未打包的空间 ${await spaceName(meta.space)}`);
    for (const kind of ["mcpServers", "skills"] as const) {
      const selected = kind === "skills" ? skills : mcp;
      for (const n of Array.isArray(meta[kind]) ? meta[kind] : []) if (!selected.includes(String(n))) warnings.push(`档案 ${name} 的 ${kind} 引用了未打包的 ${n}`);
    }
    meta.tools = expandTools(Array.isArray(meta.tools) ? meta.tools.map(String) : []);
    for (const t of meta.tools as string[]) tools.add(t);
    meta.mcpServers = Array.isArray(meta.mcpServers) ? [...meta.mcpServers] : [];
    // Legacy inline MCP definitions become manifest entries too: values never travel,
    // and their commands must pass the same trust gate as named servers.
    const inline = readAgentSpec(app, name).mcp;
    for (const [key, server] of Object.entries(inline)) {
      let short = `inline-${Object.keys(definitions).length + 1}`;
      while (mcp.includes(short) || Object.hasOwn(definitions, short)) short += "x";
      definitions[short] = "url" in server ? { url: server.url, headers: Object.keys(server.headers), readOnly: server.readOnly } : { command: server.command, args: server.args, env: Object.keys(server.env), readOnly: server.readOnly };
      (meta.mcpServers as string[]).push(short);
      warnings.push(`档案 ${name} 的内嵌 MCP ${key} 转成 ${short}，只保留密钥名`);
    }
    delete meta.mcp;
    files.set(`agents/${name}.md`, Buffer.from(`---\n${YAML.stringify(meta)}---\n${body}\n`));
  }
  for (const name of skills) collectTree(readSkill(app, name).dir, `skills/${name}`, files);
  const ruleNames = await seqMap(rules, async (id, i) => {
    const rule = await getRule(app, id);
    if (rule.temporary) throw new HttpError(400, "临时规则不能打包");
    const name = `rule-${i + 1}`;
    // Stored ids, origin, counters and timestamps belong to this installation only.
    // What the owner chose for this installation (a script, a forward target, 完全访问, the conversation,
    // the AI, an unpacked space) stays here: contributions.ts portableRule.
    let data;
    try { data = await portableRule(ruleInputSchema.parse({ ...rule, enabled: false }), (id) => spaceIds.has(id)); }
    catch (e) { throw new HttpError(400, `规则「${rule.name}」：${(e as Error).message}`); }
    const omitted = [...new Set([rule.spaceId, ...rule.actions.flatMap((a) => a.type === "agent" ? [a.space] : [])].filter((id): id is string => !!id && !spaceIds.has(id)))];
    if (omitted.length || rule.conversationId || rule.actions.some((a) => a.type === "agent" && (a.ai || a.fullAccess)))
      warnings.push(`规则「${rule.name}」的${omitted.length ? `所属空间 ${(await seqMap(omitted, spaceName)).join("、")} 未打包；` : ""}发到的会话、指定的 AI 和完全访问没有带走：装上后在规则页重新选`);
    files.set(`rules/${name}.yaml`, Buffer.from(YAML.stringify(data)));
    return name;
  });
  // A flow travels as its file; the skills, agents and object kinds it names are the receiver's to have.
  const flows = [...new Set(o.flows)];
  for (const id of flows) {
    const f = await readFlow(app, id), raw = listFlows(app).find((x) => x.id === id)!.raw, doc = YAML.parseDocument(raw);
    // Which space keeps it, and the flow it was copied from, are this instance's: the receiver gets a shared one.
    const local = [doc.delete("space"), doc.delete("from")].includes(true);
    files.set(`flows/${id}.yaml`, Buffer.from(local ? String(doc) : raw));
    for (const s of f.stages) {
      const by = (typeof s.by === "object" ? s.by : {}) as { run?: { agent?: string; skill?: string }; object?: string; agent?: string; skill?: string };
      const done = (typeof s.done === "object" ? s.done : {}) as { object?: string };
      const skill = by.skill ?? by.run?.skill, agent = by.agent ?? by.run?.agent;
      if (skill && !skills.includes(skill)) warnings.push(`流程 ${id} 的阶段「${s.name}」用的技能 ${skill} 未打包`);
      if (agent && agent !== "assistant" && !agents.includes(agent)) warnings.push(`流程 ${id} 的阶段「${s.name}」交给的档案 ${agent} 未打包`);
      for (const kind of new Set([by.object, done.object].filter((k): k is string => !!k?.includes(":")))) warnings.push(`流程 ${id} 的阶段「${s.name}」用到对象类型 ${kind}：接收方要先启用提供它的插件`);
    }
  }
  for (const key of new Set(o.answers)) {
    const [kind, id] = key.split("/") as [AnswerKind, string];
    const raw = libraryAnswer(app, kind, id);
    if (raw === null) throw new HttpError(400, `回答方式 ${key} 没有改过、也不是新增的，不用打包`);
    files.set(`answers/${key}.md`, Buffer.from(raw));
  }
  const sets = new Set<string>();
  for (const spaceId of new Set(o.outlines)) {
    const s = await packableSpace(app, spaceId), sections = exportPackOutline(app, spaceId);
    if (!sections.length) throw new HttpError(400, `空间 ${s.name} 还没有收录提纲`);
    // 套名就是空间名，去掉不能做目录名的字符；重名时带上空间 id。
    let set = s.name.replace(/[\\/:*?"<>|]/g, "-").replace(/^\.+/, "") || s.id;
    if (sets.has(set)) set = `${set}-${s.id}`;
    sets.add(set);
    for (const section of sections) files.set(`outlines/${set}/${section.id}.md`, Buffer.from(section.raw));
  }
  const servers = listMcpServers(app);
  for (const name of mcp) {
    const s = servers.find((s) => s.name === name);
    if (!s) throw new HttpError(404, `没有 MCP 服务 ${name}`);
    definitions[name] = { description: s.description, readOnly: s.readOnly, ...(s.kind === "url" ? { url: s.url, headers: s.secrets.map((s) => s.name) } : { command: s.command, args: s.args, env: s.secrets.map((s) => s.name) }) };
  }
  const manifest = manifestSchema.parse({ id: o.id, name: o.name, description: o.description, spaces, agents, skills, rules: ruleNames, flows, mcp: definitions, tools: [...tools], ...(scenario ? { scenario: scenario.metadata } : {}) });
  files.set("plugin.yaml", Buffer.from(YAML.stringify(manifest)));
  if (scenario?.file) files.set(PRESET_FILE, scenario.file);
  const keys = secretValues(app), hits: string[] = [], personal = new Set<string>();
  for (const [file, bytes] of files) {
    if (bytes.includes(0)) continue;
    const raw = bytes.toString("utf8");
    const secretLines = new Set<number>();
    for (const key of keys) {
      for (let at = raw.indexOf(key); at >= 0; at = raw.indexOf(key, at + key.length)) secretLines.add(raw.slice(0, at).split("\n").length - 1);
    }
    raw.split(/\r?\n/).forEach((line, i) => {
      // A stored key never leaves, whatever is allowed: --allow only lets a home path through.
      if (secretLines.has(i)) hits.push(`${file}:${i + 1}：存储的密钥（不能放行，先从文件里拿掉）`);
      if (/\/(?:Users|home)\/[^/\s]+\/|[A-Za-z]:[\\/]Users[\\/][^\\/\s]+[\\/]/i.test(line)) {
        const detail = `${file}:${i + 1}：用户目录绝对路径`;
        if (o.allow.includes(file)) warnings.push(`已按 --allow 放行 ${detail}`);
        else hits.push(detail);
      }
      // Not refused (a rule is often about one chat), but the owner should look before sharing it.
      if (/\b(?:oc|ou|on)_[0-9a-f]{20,}\b|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.test(line)) personal.add(file);
    });
  }
  for (const file of personal) warnings.push(`${file} 里有会话或人员的 id、邮箱：分享前核对`);
  if (hits.length) throw new HttpError(400, `没有写入场景包。以下位置需要清理；用户目录路径可以逐文件用 --allow <file> 放行，存储的密钥不能放行（MCP 密钥值始终不导出）：\n${hits.join("\n")}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, bytes] of files) { const file = join(dir, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); }
  return { dir, warnings };
}
