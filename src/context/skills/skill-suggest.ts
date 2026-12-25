import { dbTurn, dbStart } from "../../core/db.ts";
import { seqFilter } from "../../core/seq.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { OWNER, personalSpaceId } from "../../core/users.ts";
import { embeddingId } from "../search/vectors/embedding-index.ts";
import { embedQuery, embeddingSpaces, embedTexts } from "../search/vectors/embeddings.ts";
import { groupOf, loadSkillGroups, skillEnabled } from "./skill-groups.ts";
import { listSkills, skillUsable } from "../../kernel/agent/prompt/specs.ts";
import { taskSkills } from "../../kernel/modules/context-registry.ts";

/**
 * Skills close to what a turn or a task is about, put in front of the agent with their descriptions
 * (as passive recall does with memories). With this on and vectors there, a run's standing
 * instructions list the other skills by name only (specs.ts skillIndex `compact`), and a message that
 * has nothing to do with any skill carries none of their descriptions.
 *
 * Each skill's `name：description` is embedded once and kept in `<home>/cache/skill-vectors.json` by
 * the hash of that text, per embedding model. Vectors are made in the background: until every skill
 * has one, `skillSuggestReady` is false and runs get the full directory as before.
 */
type State = { model: string; vectors: Map<string, Float32Array>; building: Promise<void> | null; retryAt: number };
const states = new WeakMap<App, State>();

const file = (app: App) => join(app.home, "cache", "skill-vectors.json");
const hashOf = (text: string) => createHash("sha1").update(text).digest("hex");
const textOf = (s: { name: string; description: string }) => `${s.name}：${s.description}`;

type Candidate = { name: string; description: string; group?: string; hash: string };

async function candidates(app: App, outside?: ReadonlySet<string>): Promise<Candidate[]> {
  const groups = loadSkillGroups(app, outside);
  const attached = taskSkills();
  return (await seqFilter(listSkills(app, { exclude: outside }), async (s) => !attached.has(s.name) && await skillUsable(app, s) && skillEnabled(groups, s.name)))
    .map((s) => ({ name: s.name, description: s.description, group: groupOf(groups, s.name), hash: hashOf(textOf(s)) }));
}

function stateOf(app: App, model: string): State {
  let st = states.get(app);
  if (st && st.model === model) return st;
  st = { model, vectors: new Map(), building: null, retryAt: 0 };
  try {
    const raw = JSON.parse(readFileSync(file(app), "utf8")) as { model?: string; vectors?: Record<string, string> };
    if (raw.model === model) {
      for (const [hash, b64] of Object.entries(raw.vectors ?? {})) {
        const buf = Buffer.from(b64, "base64");
        st.vectors.set(hash, new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4).slice());
      }
    }
  } catch {}
  states.set(app, st);
  return st;
}

function build(app: App, st: State, list: Candidate[]) {
  return (st.building ??= embedMissing(app, st, list).finally(() => (st.building = null)));
}

async function embedMissing(app: App, st: State, list: Candidate[]) {
  try {
    const missing = list.filter((c) => !st.vectors.has(c.hash));
    // Skills are the owner's library: a plugin's vector provider sees them only when it may see the owner's own space.
    const rows = missing.length ? await embedTexts(app, missing.map(textOf), "passage", [personalSpaceId(OWNER)]) : [];
    if (!rows) {
      st.retryAt = Date.now() + 10 * 60_000;
      return;
    }
    missing.forEach((c, i) => st.vectors.set(c.hash, rows[i]));
    const current = new Set(list.map((c) => c.hash));
    for (const hash of [...st.vectors.keys()]) if (!current.has(hash)) st.vectors.delete(hash);
    mkdirSync(join(app.home, "cache"), { recursive: true });
    writeFileSync(file(app), JSON.stringify({ model: st.model, vectors: Object.fromEntries([...st.vectors].map(([hash, v]) => [hash, Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64")])) }));
  } catch (e) {
    st.retryAt = Date.now() + 10 * 60_000;
    console.warn("[omem] 给技能说明算向量失败：", (e as Error).message);
  }
}

/** Starts (or waits for) the vectors of every skill; tests and the first start wait for it. */
export async function prepareSkillVectors(app: App): Promise<boolean> {
  const model = app.config.agents.skillSuggest.enabled ? embeddingId(app.config) : null;
  if (!model) return false;
  const st = stateOf(app, model);
  // A build already under way may have started before the newest skill was saved: wait for it, then make what is still missing.
  if (st.building) await st.building;
  const list = await candidates(app);
  if (list.some((c) => !st.vectors.has(c.hash))) await build(app, st, list);
  return list.every((c) => st.vectors.has(c.hash));
}

/**
 * Whether a run starting now can rely on suggestions: the setting is on, there is a vector model and
 * every skill has its vector. Otherwise the missing vectors are made in the background for later runs.
 */
export async function skillSuggestReady(app: App): Promise<boolean> {
  const model = app.config.agents.skillSuggest.enabled ? embeddingId(app.config) : null;
  if (!model) return false;
  const st = stateOf(app, model);
  const list = await candidates(app);
  if (!list.length) return false;
  if (list.every((c) => st.vectors.has(c.hash))) return true;
  if (!st.building && Date.now() >= st.retryAt) await dbStart(() => build(app, st, list));
  return false;
}

/** Look up skill texts in the same model cache, adding missing entries without pruning other skills. */
export async function skillTextVectors(app: App, texts: string[], sourceSpaces: readonly string[] = [personalSpaceId(OWNER)]): Promise<Map<string, Float32Array> | null> {
  const model = app.config.agents.skillSuggest.enabled ? embeddingId(app.config) : null;
  if (!model) return null;
  const st = stateOf(app, model);
  while (st.building) await st.building;
  const stillSelected = () => app.config.agents.skillSuggest.enabled && embeddingId(app.config) === model
    && embeddingSpaces(app, sourceSpaces)?.length === new Set(sourceSpaces).size;
  if (!stillSelected()) return null;
  const hashes = new Map([...new Set(texts)].map(text => [text, hashOf(text)]));
  const missing = [...hashes].filter(([, hash]) => !st.vectors.has(hash));
  if (missing.length) {
    st.building = dbTurn(async () => {
      try {
        const rows = await embedTexts(app, missing.map(([text]) => text), "passage", sourceSpaces);
        if (!rows || !stillSelected()) return;
        missing.forEach(([, hash], i) => st.vectors.set(hash, rows[i]));
        mkdirSync(join(app.home, "cache"), { recursive: true });
        writeFileSync(file(app), JSON.stringify({ model, vectors: Object.fromEntries([...st.vectors].map(([hash, v]) => [hash, Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64")])) }));
      } catch (e) {
        console.warn("[omem] 给技能说明算向量失败：", (e as Error).message);
      }
    }).finally(() => { st.building = null; });
    await st.building;
  }
  if (!stillSelected()) return null;
  const found = new Map<string, Float32Array>();
  for (const [text, hash] of hashes) {
    const v = st.vectors.get(hash);
    if (!v) return null;
    found.set(text, v);
  }
  return found;
}

export type SkillHit = { name: string; description: string; group?: string; score: number };
/** How the skills scored against one text, kept on the run (a `skills` event) to see why something was or was not suggested. */
export type SkillTrace = { n: number; mean: number; sd: number; threshold: number; standout: number; top: { name: string; score: number; z: number; suggested: boolean }[] };

/**
 * With dozens of skills some description is always the least far from any text, and a model that
 * scores everything high (bge-m3) puts that one past any fixed threshold. So a skill must also stand
 * out from the others for this text: `agents.skillSuggest.standout` standard deviations above the
 * mean score of all of them. Fewer skills than STANDOUT_MIN have no distribution to stand out from;
 * the threshold decides.
 */
const STANDOUT_MIN = 30;

/**
 * The skills closest to `text`, at most `agents.skillSuggest.limit`, each at or above its threshold
 * and standing out from the rest; empty when nothing is (an unrelated message costs nothing).
 * `exclude`: skills the run was already told about with their descriptions, or suggested earlier in
 * the same session.
 */
export async function suggestSkills(app: App, input: { text: string; sourceSpace: string; exclude?: ReadonlySet<string>; outside?: ReadonlySet<string>; trace?: (t: SkillTrace) => void }): Promise<SkillHit[]> {
  const cfg = app.config.agents.skillSuggest;
  const model = cfg.enabled ? embeddingId(app.config) : null;
  const text = input.text.trim();
  if (!model || text.length < 4) return [];
  const st = stateOf(app, model);
  const list = (await candidates(app, input.outside)).filter((c) => st.vectors.has(c.hash));
  if (!list.some((c) => !input.exclude?.has(c.name))) return [];
  const q = await embedQuery(app, text, "query", undefined, [input.sourceSpace]);
  if (!q) return [];
  const scored: (SkillHit & { z: number })[] = [];
  for (const c of list) {
    const v = st.vectors.get(c.hash)!;
    if (v.length !== q.length) continue;
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[i] * q[i];
    scored.push({ name: c.name, description: c.description, group: c.group, score: s, z: 0 });
  }
  if (!scored.length) return [];
  const mean = scored.reduce((a, x) => a + x.score, 0) / scored.length;
  const sd = Math.sqrt(scored.reduce((a, x) => a + (x.score - mean) ** 2, 0) / scored.length);
  for (const x of scored) x.z = sd > 0 ? (x.score - mean) / sd : 0;
  scored.sort((a, b) => b.score - a.score);
  const stands = (x: { z: number }) => scored.length < STANDOUT_MIN || x.z >= cfg.standout;
  const hits = scored.filter((x) => !input.exclude?.has(x.name) && x.score >= cfg.threshold && stands(x)).slice(0, cfg.limit);
  const picked = new Set(hits.map((h) => h.name));
  const round = (n: number) => Math.round(n * 1000) / 1000;
  input.trace?.({ n: scored.length, mean: round(mean), sd: round(sd), threshold: cfg.threshold, standout: cfg.standout, top: scored.slice(0, 6).map((x) => ({ name: x.name, score: round(x.score), z: Math.round(x.z * 10) / 10, suggested: picked.has(x.name) })) });
  return hits.map(({ z: _z, ...h }) => h);
}

/** A suggestion says what the skill is for; the whole description is one read_skill away. */
const DESCRIPTION_CHARS = 120;
const brief = (text: string) => (text.length > DESCRIPTION_CHARS ? `${text.slice(0, DESCRIPTION_CHARS)}…` : text);

/** The block a turn (or a task) carries; empty when nothing was close. */
export function skillBlock(hits: SkillHit[], about: "这条消息" | "这次任务" = "这条消息"): string {
  if (!hits.length) return "";
  const lines = hits.map((h) => `- ${h.name}${h.group ? `（分组 ${h.group}）` : ""}：${brief(h.description)}`);
  return `## 可能用得上的技能\n\n按${about}自动找到的，只供参考：不相关就忽略；要用就先 read_skill 读全文再照做。\n\n${lines.join("\n")}`;
}
