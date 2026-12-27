import { seqFilter, seqFind } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { allProfiles, listedModelsOf, type AgentProfile } from "../../../core/config.ts";
import { pairedIn } from "../../peers/peers.ts";
import { HttpError } from "../../../core/util.ts";
import { automaticNames, backendProgram, commonBackendAliases } from "../backends/backend-names.ts";
import { cachedMachineLoginState } from "../accounts/machine-login.ts";
import { OWNER } from "../../../core/users.ts";
import { isAiMember, memberAccountPlan } from "../accounts/accounts.ts";
import { memberLoginGroupPick } from "../execution.ts";
import { groupPick } from "./ai-policy.ts";
import { backendAvailable } from "../backends/availability.ts";
import { acpCatalog, installHint } from "../backends/catalog.ts";
import { userProbe } from "../../../loops/improve/probe.ts";

export type AiPick = { profile: string; model?: string; effort?: string };
export type AiSpec = {
  ai?: AiPick;
  group?: string;
  rest: string;
  notes: string[];
  ambiguous?: (AiPick & { model: string })[];
  unknown?: string;
};

const compact = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const effortValues: Record<string, string> = { 低: "low", 中: "medium", 高: "high", 极高: "xhigh", 最高: "max" };
const effortEnd = /(?:\beffort\s*[:=]\s*([\w.-]+)|(minimal|medium|xhigh|high|low|max|极高|最高|低|中|高))$/i;

// Only correct a complete command word. A short prefix or an arbitrary sentence is not a typo.
function oneLetterAway(a: string, b: string) {
  if (!/^[a-z]{5,}$/.test(a) || !/^[a-z]{5,}$/.test(b) || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + Number(a.length >= b.length)) === b.slice(i + Number(b.length >= a.length));
}

function effortOf(args: string) {
  const level = effortEnd.exec(args);
  const shorthand = level?.[2]?.toLowerCase();
  const effort = level?.[1]?.toLowerCase() ?? (shorthand && (effortValues[shorthand] ?? shorthand));
  return { model: (level ? args.slice(0, level.index) : args).trim(), effort };
}

const isLink = (token: string) => /:\/\/|^www\./i.test(token);

type Arguments = { model: string; effort?: string; rest: string };

/**
 * The model, effort and task after a backend name. Only the first line, up to its first Chinese
 * sentence or link, can name the AI. Of those words, the longest beginning that names a model the
 * backend has is the model (`opus 5.5`, `gemini-4-neon`), an effort may follow it, and the rest is the
 * task: `/agy neon https://… 改一下` is neon plus a task. When no beginning names a model, those words
 * are reported as an unknown model: an English task goes on the next line.
 */
async function argumentsOf(text: string, resolves: (model: string) => boolean | Promise<boolean>): Promise<Arguments> {
  const [line, ...lines] = text.replace(/^[^\S\n]+/, "").split(/\r?\n/);
  // A Chinese effort is still an AI argument. A following Chinese sentence starts the task.
  const han = line.search(/\p{Script=Han}/u);
  let end = han < 0 ? line.length : han;
  const levelInChinese = /^(极高|最高|低|中|高)(?=\s|$)/.exec(line.slice(end));
  if (levelInChinese) end += levelInChinese[0].length;
  const tokens: { text: string; end: number }[] = [];
  for (const m of line.slice(0, end).matchAll(/\S+/g)) {
    if (isLink(m[0])) break;
    tokens.push({ text: m[0], end: m.index + m[0].length });
  }
  const restAfter = (k: number) => [line.slice(k ? tokens[k - 1].end : 0).trimStart(), ...lines].join("\n").trim();
  for (let k = tokens.length; k > 0; k--) {
    const words = line.slice(tokens[0].end - tokens[0].text.length, tokens[k - 1].end);
    // A model whose own name ends like an effort (…-medium) is that model, not the effort.
    if (await resolves(words)) return { model: words, rest: restAfter(k) };
    const { model, effort } = effortOf(words);
    if (effort && (!model || await resolves(model))) return { model, effort, rest: restAfter(k) };
  }
  if (!tokens.length) return { model: "", rest: restAfter(0) };
  // Nothing matches: the words were meant as the model (an English task goes on the next line).
  const { model, effort } = effortOf(line.slice(tokens[0].end - tokens[0].text.length, tokens.at(-1)!.end));
  return { model, effort, rest: restAfter(tokens.length) };
}

async function modelsFor(app: App, profile: AgentProfile, userId: string) {
  const probe = await userProbe(app, userId, profile.id);
  const models = profile.keyModels ?? (probe?.models.length ? probe.models : profile.model ? [profile.model] : []);
  const names = profile.keyRef ? listedModelsOf(profile.keyRef)?.endpoints : undefined;
  return models.map(id => ({ id, name: probe?.modelNames?.[id] ?? names?.[id] ?? id }));
}

function resolveModel(models: Awaited<ReturnType<typeof modelsFor>>, query: string) {
  const q = compact(query);
  const exact = models.filter(m => m.id.toLowerCase() === query.toLowerCase());
  if (exact.length) return exact;
  const normalized = models.filter(m => compact(m.name) === q);
  if (normalized.length) return normalized;
  const contained = q ? models.filter(m => compact(m.name).includes(q) || compact(m.id).includes(q)) : [];
  return contained.length ? contained : models.filter(m => sameWords(query, m));
}

// Letters and digits written together are two words (neon4, 4neon, g1), on both sides alike.
const wordsOf = (s: string) => s.toLowerCase().replace(/(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/gu, " ")
  .split(/[^\p{L}\p{N}.]+/u).map(w => w.replace(/^\.+|\.+$/g, "")).filter(Boolean);
/** Every word of the query is a word of the model's id or name, in any order: gemini-neon-4, neon 4, neon4. */
function sameWords(query: string, m: { id: string; name: string }) {
  const q = wordsOf(query);
  return q.length > 1 && [m.id, m.name].some(s => { const own = new Set(wordsOf(s)); return q.every(w => own.has(w)); });
}

// The profile whose models include one named by this word, as loosely as `commands.match.bareModel`
// allows: the whole id or name; its words in any order (neon4); a name a model's word starts with
// (opus → claude-opus-5-5), or one contained with its version (opus5.5).
async function modelOwner(app: App, profiles: AgentProfile[], word: string, userId: string): Promise<{ profile: AgentProfile; exact: boolean } | undefined> {
  const level = app.config.commands?.match.bareModel ?? "prefix";
  if (level === "off") return undefined;
  const role = app.config.agents.roles.assistant ?? app.config.agents.default;
  const configured = new Set(app.config.agents.profiles.map(p => p.id));
  const preferred = app.config.commands?.prefer[word];
  const order = (await seqFilter([...profiles], p => backendAvailable(p, app.home, app, userId))).sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred)
    || Number(b.id === role) - Number(a.id === role) || Number(!!a.peer) - Number(!!b.peer) || Number(configured.has(b.id)) - Number(configured.has(a.id)));
  const q = compact(word);
  // Words of letters shorter than 3 (the g of g1) say too little to stand for a model by themselves.
  const wordsCount = level !== "exact" && wordsOf(word).every(w => /\d/.test(w) || w.length >= 3);
  const exact = (m: { id: string; name: string }) => m.id.toLowerCase() === word || (q.length > 2 && compact(m.name) === q) || (wordsCount && sameWords(word, m));
  const named = await seqFind(order, async p => (await modelsFor(app, p, userId)).some(exact));
  if (named) return { profile: named, exact: true };
  if (level !== "prefix") return undefined;
  const letters = /^([a-z][a-z-]*?)(\d[\d.]*)?$/.exec(word);
  if (!letters || letters[1].length < 3) return undefined;
  const matches = (m: { id: string; name: string }) => [m.id, m.name].some(s =>
    letters[2] ? compact(s).includes(q) : s.toLowerCase().split(/[^a-z0-9]+/).some(part => part.startsWith(letters[1])));
  const guess = await seqFind(order, async p => (await modelsFor(app, p, userId)).some(matches));
  return guess && { profile: guess, exact: false };
}

/** Every word a backend answers to as a command (its automatic names and aliases), lower case. */
function backendWords(profiles: AgentProfile[], devices: Map<string, string | undefined>) {
  const names = new Map<string, AgentProfile[]>();
  for (const p of profiles) {
    for (const alias of [...automaticNames(p, p.peer && devices.get(p.peer.id)), ...(p.aliases ?? [])]) {
      const key = alias.toLowerCase();
      const list = names.get(key) ?? [];
      if (!list.includes(p)) list.push(p);
      names.set(key, list);
    }
  }
  return names;
}

export type CommandConflict = { word: string; kind: "backend" | "model"; backends: { id: string; name: string }[]; current: string | null; preferred: string | null };

/**
 * Words that more than one usable backend answers to (设置 → 系统 → 命令): a backend name several share
 * (gemini, codex with a key), and a model id several backends have (/claude-opus-5-5). An ACP backend and
 * its CLI fallback are one choice. `current` is the one the word picks now, `preferred` the owner's choice.
 */
export async function commandConflicts(app: App, userId: string): Promise<CommandConflict[]> {
  const profiles = await seqFilter(allProfiles(app.config), p => backendAvailable(p, app.home, app, userId));
  const devices = new Map(pairedIn(app.home).map(p => [p.id, p.back?.name]));
  const choice = (p: AgentProfile) => p.keyRef || p.peer ? p.id : backendProgram(p);
  const isConflict = (word: string, list: AgentProfile[]) => !/\s/.test(word) && new Set(list.map(choice)).size > 1;
  const label = (p: AgentProfile) => ({ id: p.id, name: p.name ?? p.id });
  const out: CommandConflict[] = [];
  for (const [word, list] of backendWords(profiles, devices)) {
    if (!isConflict(word, list)) continue;
    out.push({ word, kind: "backend", backends: list.map(label), current: (await parseAiSpec(app, "/" + word, { userId })).ai?.profile ?? null, preferred: app.config.commands?.prefer[word] ?? null });
  }
  const byModel = new Map<string, AgentProfile[]>();
  for (const p of profiles) for (const m of await modelsFor(app, p, userId)) {
    const key = m.id.toLowerCase();
    if (!byModel.has(key)) byModel.set(key, []);
    if (!byModel.get(key)!.includes(p)) byModel.get(key)!.push(p);
  }
  for (const [word, list] of byModel) {
    if (!isConflict(word, list)) continue;
    out.push({ word, kind: "model", backends: list.map(label), current: (await modelOwner(app, allProfiles(app.config), word, userId))?.profile.id ?? null, preferred: app.config.commands?.prefer[word] ?? null });
  }
  return out.sort((a, b) => a.kind.localeCompare(b.kind) || a.word.localeCompare(b.word));
}

export function validateCommandNames(config: App["config"], home: string, commands: string[]) {
  const devices = new Map(pairedIn(home).map(p => [p.id, p.back?.name]));
  const occupied = new Map<string, Set<string>>();
  const register = (name: string, owner: string, unique: boolean) => {
    const key = name.toLowerCase();
    const owners = occupied.get(key) ?? new Set<string>();
    const other = [...owners].find(value => value !== owner);
    if (unique && other) throw new HttpError(400, `${owner} 的命令词「${name}」与${other}重名`);
    owners.add(owner);
    occupied.set(key, owners);
  };
  for (const c of commands) register(c, "命令 /" + c, false);
  const profiles = allProfiles(config);
  for (const p of profiles) for (const name of automaticNames(p, p.peer && devices.get(p.peer.id))) register(name, "后端 " + p.id, false);
  for (const g of config.agents.groups) for (const name of [g.id, g.name]) register(name, "组 " + g.id, true);
  for (const p of profiles) for (const name of p.aliases ?? []) register(name, "后端 " + p.id, true);
  for (const s of config.commands?.shortcuts ?? []) register(s.name, "快捷命令 /" + s.name, true);
  for (const [word, id] of Object.entries(config.commands?.prefer ?? {}))
    if (!profiles.some(p => p.id === id)) throw new HttpError(400, `命令词「${word}」选的后端 ${id} 不存在`);
}

export async function parseAiSpec(app: App, text: string, { userId, waitForLogin = false, bareModel = false }: { userId: string; waitForLogin?: boolean; bareModel?: boolean }): Promise<AiSpec> {
  const body = text.trim().replace(/^\//, "");
  const lower = body.toLowerCase();
  const result: AiSpec = { rest: text.trim(), notes: [] };
  const profiles = allProfiles(app.config);
  const devices = new Map(pairedIn(app.home).map(p => [p.id, p.back?.name]));
  const names = backendWords(profiles, devices);
  const groups = app.config.agents.groups;
  const groupNames = groups.flatMap(g => [g.id, g.name].map(n => n.toLowerCase()));
  // /claudeopus5.5 runs into its arguments, but /gemini-4-neon is a model id, not /gemini with "-4-neon".
  let name = [...names.keys(), ...groupNames].filter(k => lower.startsWith(k) && !/^[-_.]/.test(lower.slice(k.length)))
    .sort((a, b) => b.length - a.length)[0];
  let length = name?.length ?? 0;
  const word = lower.split(/\s/, 1)[0].split(/(?=\p{Script=Han})/u, 1)[0];
  if ((!name || (word !== name && word.length === name.length + 1)) && app.config.commands?.match.typo !== false) {
    const close = [...names.keys()].filter(k => oneLetterAway(word, k));
    if (close.length === 1) {
      name = close[0];
      length = word.length;
      result.notes.push("按 /" + name + " 理解");
    }
  }
  if (!name) {
    // A slash command that is a bare model name (/opus, /sonnet high, /astra): the backend that has
    // that model, the conversation role's own backend first. Only for the command itself, not for the
    // free text after /topic or /跟进, whose first English word may happen to begin a model name.
    const owner = bareModel && word ? await modelOwner(app, profiles, word, userId) : undefined;
    if (!owner) return result;
    const named = await parseAiSpec(app, "/" + owner.profile.id + " " + body, { userId, waitForLogin });
    // A word that is exactly one of the models answers for itself, also when that backend cannot be used now.
    return named.ai || named.ambiguous || (owner.exact && named.unknown) ? named : result;
  }
  let tail = body.slice(length);
  const group = groups.find(g => [g.name, g.id].some(n => n.toLowerCase() === name));
  if (userId !== OWNER && !await isAiMember(app, userId)) return { ...result, unknown: "这个账号不能选择 AI。" };
  if (group) {
    result.group = group.id;
    result.rest = tail.trim();
    const usable = userId === OWNER ? undefined : async (p: AgentProfile) => (await memberAccountPlan(app, userId, p, false, waitForLogin)).kind !== "blocked";
    const pick = waitForLogin && userId !== OWNER ? await memberLoginGroupPick(app, group.id, userId) : await groupPick(app, group.id, userId, undefined, false, usable);
    if (!pick) return { ...result, unknown: "AI 组「" + group.name + "」当前没有可用后端。" };
    result.ai = pick;
    return result;
  }

  let candidates = names.get(name)!;
  if (candidates.some(p => p.id.toLowerCase() === name) && (name.includes("@") || name.endsWith("-cli"))) candidates = candidates.filter(p => p.id.toLowerCase() === name);
  // Key names may contain Chinese. Consume the key before finding the beginning of the task.
  const selectors = app.config.ai.providers.flatMap(k => [k.name, k.id].filter(Boolean).map(label => ({ id: k.id, label: label.toLowerCase() })));
  for (const token of tail.split("\n", 1)[0].matchAll(/\S+/g)) {
    const label = token[0].replace(/^@/, "").toLowerCase();
    const key = selectors.find(k => k.label === label && candidates.some(p => p.keyRef === k.id));
    const qualified = key ? candidates.filter(p => p.keyRef === key.id)
      : candidates.filter(p => p.peer && [p.peer.id, devices.get(p.peer.id)].some(n => n?.toLowerCase() === label));
    if (qualified.length) {
      candidates = qualified;
      tail = tail.slice(0, token.index) + tail.slice(token.index + token[0].length);
      break;
    }
    if (/\p{Script=Han}/u.test(token[0]) && !Object.hasOwn(effortValues, token[0])) break;
  }
  const login = (p: AgentProfile) => cachedMachineLoginState(app, p.loginDir ? p.id : backendProgram(p));
  const available = await seqFilter(candidates, async p => await backendAvailable(p, app.home, app, userId)
    && (userId !== OWNER || p.peer || p.keyRef || login(p) !== "none"));
  if (!available.length) {
    const entry = acpCatalog.find(e => e.id === (commonBackendAliases[name] ?? backendProgram(candidates[0])));
    return { ...result, unknown: [name + " 没装或现在不可用。", entry && installHint(entry)].filter(Boolean).join(" ") };
  }
  const accessible = await seqFilter(available, async p => userId === OWNER || (await memberAccountPlan(app, userId, p, false, waitForLogin)).kind !== "blocked");
  if (!accessible.length) return { ...result, unknown: "你的账号不能使用 " + name + "。" };
  const configured = new Set(app.config.agents.profiles.map(p => p.id));
  const accountRank = (p: AgentProfile) => p.keyRef || p.peer ? 2 : login(p) === "logged-in" ? 0 : 1;
  const matchesAlias = (p: AgentProfile) => commonBackendAliases[name] === backendProgram(p);
  // The backend the owner chose for this word (设置 → 系统 → 命令), else the automatic order.
  const preferred = app.config.commands?.prefer[name];
  accessible.sort((a, b) => Number(b.id === preferred) - Number(a.id === preferred)
    || accountRank(a) - accountRank(b)
    || Number(matchesAlias(b)) - Number(matchesAlias(a))
    || Number(a.id.endsWith("-cli")) - Number(b.id.endsWith("-cli"))
    || Number(configured.has(b.id)) - Number(configured.has(a.id))
    || Number(b.id.toLowerCase() === name) - Number(a.id.toLowerCase() === name));
  const first = accessible[0];
  const keys = accessible.filter(q => q.keyRef);
  const lookup = async (query: string) => {
    const own = await modelsFor(app, first, userId);
    const hits = resolveModel(own, query);
    if (hits.length || keys.length !== 1 || keys[0] === first) return { p: first, models: own, hits };
    const alternatives = await modelsFor(app, keys[0], userId);
    const found = resolveModel(alternatives, query);
    return found.length ? { p: keys[0], models: alternatives, hits: found } : { p: first, models: own, hits };
  };
  const { model, effort, rest } = await argumentsOf(tail, async query => (await lookup(query)).hits.length > 0);
  result.rest = rest;
  let { p, models, hits } = model ? await lookup(model) : { p: first, models: await modelsFor(app, first, userId), hits: [] as Awaited<ReturnType<typeof modelsFor>> };
  // A CLI fallback of the same program as the ACP backend picked is not another choice (a subset of it).
  const fallback = (q: AgentProfile) => p.transport === "acp" && q.transport !== "acp" && !q.peer && !q.keyRef && backendProgram(q) === backendProgram(p);
  const others = accessible.filter(q => q !== p && !fallback(q));
  if (others.length && p.id !== preferred) result.notes.push("还有 " + others.map(q => q.peer ? `/${backendProgram(q)} ${devices.get(q.peer.id) || q.peer.id}` : "/" + q.id).join("、") + "，可用对应命令或设备名选");
  const base: AiPick = { profile: p.id, ...(effort ? { effort } : {}) };
  if (!model) return { ...result, ai: base };
  if (!hits.length) return { ...result, unknown: "找不到模型 " + model + "。可选：" + (models.map(m => m.name).join("、") || "还没有检测到模型") };
  if (hits.length > 1 && !/\d/.test(model) && new Set(hits.map(m => compact(m.name.replace(/\d+(?:[.-]\d+)*/g, "")))).size === 1) {
    hits.sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }));
    if (hits[0].name !== hits[1].name) {
      result.notes.push(model + " → " + hits[0].name + "（最新的）");
      hits = hits.slice(0, 1);
    }
  }
  if (hits.length > 1) return { ...result, ambiguous: hits.map(m => ({ ...base, model: m.id })) };
  return { ...result, ai: { ...base, model: hits[0].id } };
}
