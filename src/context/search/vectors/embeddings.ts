import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { App } from "../../../core/app.ts";
import { embeddingId, storedModel, recordModel, checkIndexDimensions, embeddedVectorCounts, pendingAsks, pendingChunks, pendingMemories } from "./embedding-index.ts";
import { apiEmbedder, encodeBatch, encodeEach, type EmbeddingProvider, type Kind } from "./embedding-provider.ts";
import { nextChunks } from "./chunk-backlog.ts";
import { encodeInTurn, encodeLeft, encodingPaused, pauseEncoding, resumeEncoding } from "./encode-turns.ts";
import { forgetRefused, type Refused, refusedBy, refusedNow, storeBatch } from "./encode-refused.ts";
import { vectorIndex } from "./vectors.ts";
import { pack, toFloats } from "./vector-codec.ts";
import { EMBED_CHARS } from "./embed-limit.ts";
import { all, one, run, stmt } from "../../../core/db.ts";
import { readProcess } from "../read-process.ts";
import { searchStage } from "../trace.ts";
import { modelSource, onnxThreads, osdkModelDir, prepareLocalModel } from "../local-models.ts";
import { embedders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import { notifyHost } from "../../../kernel/asks/notify.ts";
import type { Config } from "../../../core/config.ts";
import type { EntrySource } from "../text-index.ts";
import type { ClassRule } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { chunkSkip } from "../context-off.ts";
import { embedFindings, pendingFindings } from "./finding-vectors.ts";
import { embedPages, pendingPages } from "./page-vectors.ts";
import { embedUses, pendingUses } from "../uses/uses.ts";
import { chatsToRecut } from "../../sources/chunk-index.ts";
import { untilAbort } from "../../../core/util.ts";

/**
 * Optional dense retrieval. Vectors live next to chunks, packed to one signed byte a dimension
 * (vector-codec.ts), and are searched by brute-force cosine: a personal library fits in memory
 * and needs no ANN index. Changing the model clears all vectors, so mixed embeddings never
 * compete in one ranking.
 */
type Embedder = { id: string; embed(texts: string[], kind: "query" | "passage"): Promise<Float32Array[]> };

let embedder: Embedder | null | undefined;
let testEmbedder = false;
let localKey = "";
const recent = new WeakMap<App, { lastMs: number; lastError: string | null; writeError?: string }>();
export const embeddingHealth = (app: App) => recent.get(app) ?? { lastMs: 0, lastError: null };
/** How many texts the service has refused in a row, those tried again left out: it refused them before. From `HARDLY` on it is hardly about the texts. */
const refusals = new WeakMap<App, number>();
const HARDLY = 8;


export function resetEmbedder() {
  embedder = undefined;
  testEmbedder = false;
  asked.clear();
  vectorIndex().clear();
}

export async function getEmbedder(app: App, inProcess = false, checkModel = true, config = app.config): Promise<EmbeddingProvider | null> {
  const cfg = config.embeddings;
  if (testEmbedder) return embedder ?? null;
  if (cfg.provider === "none") return null;
  if (cfg.provider === "api") return apiEmbedder(app, cfg, embeddingId(config)!);
  if (cfg.provider.startsWith("plugin:")) {
    const entry = embedders.get(cfg.provider.slice(7));
    if (!entry) return null;
    const id = embeddingId(config)!;
    const current = await storedModel(app);
    if (checkModel && current && current !== id) {
      const error = `插件向量模型或维度已变化：${entry.def.name}（${entry.def.model}，${entry.def.dimensions} 维）。请在检索设置确认重建向量，或改回原来的提供者。`;
      recent.set(app, { lastMs: 0, lastError: error, writeError: error });
      const notice = current + "->" + id;
      if ((await one<{value: string}>(app.db, "select value from kv where key='embedding_model_notice'"))?.value !== notice) {
        await notifyHost(app, { title: "插件向量已暂停", body: error, urgency: "later", plain: true });
        await run(app.db, "insert or replace into kv(key,value) values('embedding_model_notice',?)", notice);
      }
      return null;
    }
    return { id, dimensions: entry.def.dimensions, maxBatch: Math.min(cfg.batch, entry.def.maxBatch ?? 256),
      maxChars: entry.def.maxChars, spaces: entry.spaces.length ? entry.spaces : undefined,
      embed: (texts, kind, signal) => entry.def.embed(texts, kind, signal) };
  }
  const key = JSON.stringify(cfg);
  if (localKey !== key) { embedder = undefined; localKey = key; }
  if (embedder !== undefined) return embedder;
  if (!inProcess && !testEmbedder) {
    // osdk first: while it is still downloading a model nothing has fetched before, there are no vectors
    // yet (asked again on the next use) rather than a second download racing it.
    const src = modelSource(cfg.model);
    if (src.via === "hub" && src.osdk && src.known) {
      void prepareLocalModel(cfg.model);
      if (modelSource(cfg.model).syncing && !src.cached) return null;
    }
    try {
      // Validate in the child before embedPending is allowed to replace an old model's vectors.
      await readProcess(app, "embedding").request({ op: "embed", texts: [], kind: "passage", config: { embeddings: cfg } }, checkModel ? 120_000 : cfg.timeoutMs);
      return (embedder = {
        id: `local:${cfg.model}`,
        embed: (texts, kind) => readProcess(app, kind === "query" ? "vector" : "embedding").request<Float32Array[]>({ op: "embed", texts, kind, config: { embeddings: cfg } }, kind === "query" ? 30_000 : 120_000),
      });
    } catch (error) {
      console.warn("[omem] 向量模型不可用，退回纯全文检索：", (error as Error).message);
      return (embedder = null);
    }
  }
  try {
    // onnxruntime keeps its CPU arena at the largest batch it has seen; turning it off gives memory
    // back after each batch at some speed cost (embeddings.memArena).
    const extractor = await loadLocalModel<any>(cfg.model, (mod, id) => mod.pipeline("feature-extraction", id, { dtype: "q8", session_options: { intraOpNumThreads: onnxThreads(), ...(cfg.memArena === false ? { enableCpuMemArena: false } : {}) } }));
    // osdk paths do not name the model, so setup records its family.
    const family = cfg.family ?? (/bge-m3/i.test(cfg.model) ? "bge-m3" : /bge.*zh/i.test(cfg.model) ? "bge-zh" : /bge/i.test(cfg.model) ? "bge" : "other");
    const isBge = family.startsWith("bge");
    embedder = {
      id: `local:${cfg.model}`,
      async embed(texts, kind) {
        const input = family === "bge-zh" && kind === "query" ? texts.map((t) => "为这个句子生成表示以用于检索相关文章：" + t) : texts;
        const result: Float32Array[] = new Array(input.length);
        for (const group of paddedGroups(input)) {
          const out = await extractor(group.map((i) => input[i]), { pooling: isBge ? "cls" : "mean", normalize: true });
          const dim = (out.dims as number[])[1];
          const data = out.data as Float32Array;
          group.forEach((at, i) => { result[at] = data.slice(i * dim, (i + 1) * dim); });
        }
        return result;
      },
    };
  } catch (error) {
    console.warn("[omem] 向量模型不可用，退回纯全文检索：", (error as Error).message);
    embedder = null;
  }
  return embedder;
}

let loading: Promise<unknown> = Promise.resolve();

/**
 * Load a transformers.js model by hub id or from a local directory (an osdk-managed model loads
 * offline). The local path is a library-wide setting, so loads run one at a time.
 */
export function loadLocalModel<T>(model: string, load: (mod: any, id: string) => Promise<T>): Promise<T> {
  const next = loading.then(async () => {
    const mod = (await import("@huggingface/transformers")) as any;
    // A directory the owner set, else osdk's pinned copy of a model named by its hub id (local-models.ts);
    // only without either does transformers.js download it itself.
    const dir = existsSync(model) ? model : osdkModelDir(model);
    mod.env.localModelPath = dir ? dirname(resolve(dir)) + "/" : "/models/";
    mod.env.allowRemoteModels = !dir;
    return load(mod, dir ? basename(resolve(dir)) : model);
  });
  loading = next.catch(() => {});
  return next;
}

/**
 * A batch is padded to its longest text, and attention memory grows with the square of that
 * length: run texts of similar length together, and fewer of them when they are long.
 */
const PADDED_CHARS = 16_000;
export function paddedGroups(texts: string[]): number[][] {
  const order = texts.map((t, i) => ({ i, n: t.length })).sort((a, b) => a.n - b.n);
  const groups: number[][] = [];
  let cur: number[] = [];
  for (const { i, n } of order) {
    if (cur.length && (cur.length + 1) * Math.max(n, 1) > PADDED_CHARS) { groups.push(cur); cur = []; }
    cur.push(i);
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/** Benchmarks and tests: use a stand-in embedder. */
export function setEmbedderForTests(e: Embedder | null) {
  testEmbedder = true;
  embedder = e;
  asked.clear();
  vectorIndex().clear();
}

export function invalidateVectors() {
  vectorIndex().clear();
}

/**
 * Embed chunks that have no vector yet. Returns how many were embedded. Not the indexes of a
 * delegation's or branch review's worktree (`wt-…`, worktree-index.ts): they live as long as the
 * review and are searched by text; a few reviews of one large branch at once are tens of thousands
 * of chunks, and embedding them took the CPU the reviewers' own tool calls needed.
 */
export async function embedPending(app: App, batch = 32): Promise<number> {
  const e = await writer(app, "chunks");
  if (!e) return 0;
  batch = Math.min(batch, e.maxBatch ?? batch);
  const rows = await nextChunks(app, batch, e.refused, e.spaces);
  if (!rows.length) return 0;
  // Text already embedded elsewhere (another copy of the same chat or document, docs/v2/kernel/multi-user.md):
  // its vector is copied instead of asking the model again.
  const twin = stmt(app.db, "select embedding from chunks where length(text) = ? and substr(text, 1, 80) = ? and embedding is not null and text = ? and (case when path != '' then path else title end) = ? and id != ? limit 1");
  const known = new Map<number, Float32Array | Error>();
  for (const r of rows) {
    const t = await twin.get(r.text.length, r.text.slice(0, 80), r.text, r.path || r.title, r.id) as { embedding: Uint8Array } | undefined;
    // The twin's stored vector, packed or the older float32 form (vector-codec.ts).
    if (t?.embedding) known.set(r.id, toFloats(t.embedding));
  }
  // Within the batch too: identical inputs are embedded once.
  const input = (r: (typeof rows)[number]) => `${r.path || r.title}\n${r.text}`.slice(0, EMBED_CHARS);
  const fresh = [...new Set(rows.filter((r) => !known.has(r.id)).map(input))];
  const made = fresh.length ? await encode(app, e, fresh, "passage", true) : [];
  if (!made || !await stillSelected(app, e)) return 0;
  const byInput = new Map(fresh.map((t, i) => [t, made[i]]));
  for (const r of rows) if (!known.has(r.id)) known.set(r.id, byInput.get(input(r))!);
  // A passage is never changed in place, but SQLite gives the number of one that was deleted to the next.
  const upd = stmt(app.db, "update chunks set embedding = ? where id = ? and title = ? and path = ? and text = ?");
  const stored: Parameters<ReturnType<typeof vectorIndex>["add"]>[1] = [];
  await storeBatch(app, e.refused, rows, (r) => String(r.id), rows.map((r) => known.get(r.id)!), async (r, vec) => {
    if ((await upd.run(pack(vec), r.id, r.title, r.path, r.text)).changes) stored.push({ id: r.id, spaceId: r.space_id, vec });
  });
  vectorIndex().add(app, stored);
  return rows.length;
}

/** Embed active memories that have no vector yet (passive recall). Run after embedPending, which resets them on a model change. */
export async function embedPendingMemories(app: App, batch = 32): Promise<number> {
  const e = await writer(app, "memories");
  if (!e) return 0;
  batch = Math.min(batch, e.maxBatch ?? batch);
  const scope = e.spaces ? ` and space_id in (${e.spaces.map(() => "?").join(",")})` : "";
  const said = (m: { subject: string; content: string }) => `${m.subject}\n${m.content}`;
  const rows = e.refused.pick(await all<{ id: string; subject: string; content: string }>(app.db,
    "select id, subject, content from memories indexed by memories_unembedded where status = 'active' and embedding is null" + scope + " order by updated_at desc limit ?", ...(e.spaces ?? []), batch + e.refused.size), said, batch);
  if (!rows.length) return 0;
  const vecs = await encode(app, e, rows.map((r) => (r.subject ? `${r.subject}：${r.content}` : r.content).slice(0, EMBED_CHARS)), "passage", true);
  if (!vecs || !await stillSelected(app, e)) return 0;
  const upd = stmt(app.db, "update memories set embedding = ? where id = ? and subject = ? and content = ?");
  return storeBatch(app, e.refused, rows, said, vecs, (r, v) => upd.run(bytes(v), r.id, r.subject, r.content));
}
const bytes = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);

/** One passage vector per question, using the same provider, model gate and batch writer as memories. */
export async function embedPendingAsks(app: App, batch = 32): Promise<number> {
  const e = await writer(app, "asks");
  if (!e) return 0;
  batch = Math.min(batch, e.maxBatch ?? batch);
  const scope = e.spaces ? ` and a.space_id in (${e.spaces.map(() => "?").join(",")})` : "";
  const said = (a: { ask: string }) => a.ask;
  const rows = e.refused.pick(await all<{ id: number; ask: string }>(app.db,
    `select a.id,a.ask from ask_vectors a indexed by ask_vectors_pending
     left join memories m on a.target_type='memory' and m.id=a.target_id
     where a.embedding is null and (a.target_type='page' or m.status='active')${scope} order by a.id desc limit ?`, ...(e.spaces ?? []), batch + e.refused.size), said, batch);
  if (!rows.length) return 0;
  const vecs = await encode(app, e, rows.map(r => r.ask), "passage", true);
  if (!vecs || !await stillSelected(app, e)) return 0;
  const upd = stmt(app.db, "update ask_vectors set embedding=? where id=? and ask=?");
  return storeBatch(app, e.refused, rows, said, vecs, (r, v) => upd.run(bytes(v), r.id, r.ask));
}

/** Pages by their own text (page-vectors.ts), past questions (uses/uses.ts) and reading results (finding-vectors.ts), with the same provider and model gate. About `batch` texts of them. */
export const embedPendingPages = (app: App, batch = 32) => embedWith(app, batch, "pages", embedPages);
export const embedPendingUses = (app: App, batch = 32) => embedWith(app, batch, "uses", embedUses);
export const embedPendingFindings = (app: App, batch = 32) => embedWith(app, batch, "findings", embedFindings);
async function embedWith(app: App, batch: number, queue: string, step: typeof embedPages): Promise<number> {
  const e = await writer(app, queue);
  if (!e) return 0;
  const size = Math.max(1, Math.min(app.config.embeddings.batch, e.maxBatch ?? Infinity));
  return step(app, e.spaces, batch, e.refused, async (texts) => {
    const out: (Float32Array | Error)[] = [];
    for (let i = 0; i < texts.length; i += size) {
      const rows = await encode(app, e, texts.slice(i, i + size).map((t) => t.slice(0, EMBED_CHARS)), "passage", true);
      if (!rows || !await stillSelected(app, e)) return null;
      out.push(...rows);
    }
    return out;
  });
}

async function stillSelected(app: App, e: EmbeddingProvider) {
  const current = await storedModel(app);
  return (testEmbedder || embeddingId(app.config) === e.id) && (!current || current === e.id);
}

/** The provider for what is stored, with those of this queue it would not take. */
type Writer = EmbeddingProvider & { refused: Refused };
async function writer(app: App, queue: string): Promise<Writer | null> {
  if (encodingPaused(app)) return null;
  const e = await getEmbedder(app);
  if (!e) return null;
  if (!await storedModel(app)) await recordModel(app, e.id);
  return await stillSelected(app, e) ? { ...e, refused: refusedBy(app, e.id, queue) } : null;
}

/** Null when the whole call came to nothing. To be stored (`write`), a text the service alone will not take is an Error in its place. */
async function encode(app: App, e: Writer, texts: string[], kind: Kind, write: true): Promise<(Float32Array | Error)[] | null>;
async function encode(app: App, e: EmbeddingProvider, texts: string[], kind: Kind): Promise<Float32Array[] | null>;
async function encode(app: App, e: EmbeddingProvider & Partial<Writer>, texts: string[], kind: Kind, write = false) {
  const at = Date.now();
  const send = (part: string[]) => encodeBatch(e, part, kind, app.config.embeddings.timeoutMs);
  const failed = (error: string) => {
    recent.set(app, { ...recent.get(app), lastMs: Date.now() - at, lastError: error, ...(write && { writeError: error }) });
    if (write) pauseEncoding(app);
  };
  try {
    const rows: (Float32Array | Error)[] = write ? await encodeEach(texts, EMBEDDING_TEST_TEXT, send) : await send(texts);
    if (!await stillSelected(app, e)) return null;
    const made = rows.find((r): r is Float32Array => !(r instanceof Error));
    if (made && e.maxBatch) await checkIndexDimensions(app, e.id, made.length, write);
    recent.set(app, { ...(write ? {} : recent.get(app)), lastMs: Date.now() - at, lastError: null });
    if (write) {
      const inRow = made ? 0 : (refusals.get(app) ?? 0) + (e.refused?.retrying ? 0 : rows.length);
      refusals.set(app, inRow);
      if (inRow >= HARDLY) failed((rows[0] as Error).message);
    }
    return rows;
  } catch (err) {
    failed((err as Error).message);
    return null;
  }
}

/** The settings were saved: what stood in the way may be gone. */
export function resumeEmbedding(app: App) { recent.delete(app); resumeEncoding(app); forgetRefused(app); }

/** Scope every use of the shared vector index, including vectors left from an earlier grant. */
export function embeddingSpaces(app: App, requested: readonly string[] | null) {
  if (!app.config.embeddings.provider.startsWith("plugin:")) return requested;
  const entry = embedders.get(app.config.embeddings.provider.slice(7));
  if (!entry) return [];
  if (!entry.spaces.length) return requested;
  return entry.spaces.filter(s => !requested || requested.includes(s));
}

/** Whether segments stored in this space get a vector, sooner or later: a provider that is away or paused comes back. */
export function embedsSpace(app: App, spaceId: string) {
  const { provider } = app.config.embeddings;
  if (provider === "none" || spaceId.startsWith("wt-")) return false;
  const plugin = provider.startsWith("plugin:") ? embedders.get(provider.slice(7)) : undefined;
  return !plugin?.spaces.length || plugin.spaces.includes(spaceId);
}

export async function embeddingStatus(app: App) {
  const cfg = app.config.embeddings;
  const isPlugin = cfg.provider.startsWith("plugin:");
  const plugin = isPlugin ? embedders.get(cfg.provider.slice(7)) : undefined;
  const unavailable = isPlugin && !plugin;
  const scoped = unavailable ? [] : plugin?.spaces.length ? plugin.spaces : undefined;
  const indexed = plugin && await storedModel(app);
  const changed = indexed && indexed !== embeddingId(app.config);
  const health = embeddingHealth(app);
  // Static SQL, the grant filtered here: the same first 1000 by id.
  const excludedSpaces = scoped ? (await all<{id: string}>(app.db, "select id from spaces where id not like 'wt-%' order by id"))
    .map(s => s.id).filter(id => !scoped.includes(id)).slice(0, 1000) : [];
  return { provider: cfg.provider, kind: isPlugin ? "plugin" : cfg.provider,
    model: isPlugin ? plugin?.def.model ?? null : cfg.model, dimensions: isPlugin ? plugin?.def.dimensions ?? null : cfg.dimensions ??
      (Number((await one<{value: string}>(app.db, "select value from kv where key='embedding_dimensions'"))?.value) || null),
    plugin: plugin?.plugin ?? null, name: plugin?.def.name ?? null, ...health,
    ...await waiting(app, scoped), embedded: await embeddedVectorCounts(app), excludedSpaces, excludedReason: unavailable ? "插件向量提供者不可用" : excludedSpaces.length ? "插件未获授权，这些空间没有向量" : null,
    recut: await chatsToRecut(app),
    state: cfg.provider === "none" ? "off" : unavailable ? "unavailable" : changed ? "model-changed" : health.writeError ? "paused" : health.lastError ? "failed" : health.lastMs ? "ready" : "idle" };
}

/** What each kind still lacks, and how many of those the service would not take (encode-refused.ts). */
async function waiting(app: App, spaces?: readonly string[]) {
  const queues = (await encodeLeft(app, spaces)).map((q) => {
    const held = refusedNow(app, q.id);
    return { ...q, ...(held?.size && q.pending ? { refused: Math.min(held.size, q.pending), reason: held.reason } : {}) };
  });
  return { pending: queues.reduce((n, q) => n + q.pending, 0), queues };
}

/** Connectivity probes send only this fixture, even for unsaved configurations. */
export const EMBEDDING_TEST_TEXT = "这是一条向量接口检测文本。";
export async function testEmbedding(app: App, cfg: Config["embeddings"]) {
  const signal = AbortSignal.timeout(cfg.timeoutMs);
  const rows = await untilAbort(signal, async () => {
    const e = await getEmbedder(app, false, false, { ...app.config, embeddings: cfg });
    if (!e) throw new Error("向量提供者不可用");
    return encodeBatch(e, [EMBEDDING_TEST_TEXT], "query", cfg.timeoutMs);
  });
  return rows[0].length;
}

/** The last questions' vectors, here and in the read process: one turn asks the same words of materials, pages, past questions and memories. */
const asked = new Map<string, Promise<Float32Array | null>>();
const ASKED = 16;
async function askedOnce(key: string, make: () => Promise<Float32Array | null>) {
  const made = asked.get(key) ?? make();
  asked.delete(key);
  asked.set(key, made);
  if (asked.size > ASKED) asked.delete(asked.keys().next().value!);
  let vector: Float32Array | null = null;
  // One that failed is asked again next time.
  try { return (vector = await made); } finally { if (!vector && asked.get(key) === made) asked.delete(key); }
}

/** One vector, or null when the configured provider is unavailable. */
export async function embedQuery(app: App, text: string, kind: Kind = "query", spaces?: readonly string[] | null, sourceSpaces?: readonly string[] | null): Promise<Float32Array | null> {
  if (app.config.embeddings.provider === "none") return null;
  const e = await getEmbedder(app);
  if (!e || !await stillSelected(app, e)) return null;
  if (e.spaces && (sourceSpaces === null || sourceSpaces?.some(id => !e.spaces!.includes(id)))) return null;
  if (e.spaces && spaces && !spaces.some(s => e.spaces!.includes(s))) return null;
  const input = text.slice(0, EMBED_CHARS);
  return askedOnce(`${e.id}\n${kind}\n${input}`, async () => (await encode(app, e, [input], kind))?.[0] ?? null);
}

/**
 * Several vectors at once (skill descriptions); null when the provider is unavailable, or is a plugin
 * that may not see material from `sourceSpaces`.
 */
export async function embedTexts(app: App, texts: string[], kind: Kind, sourceSpaces?: readonly string[] | null): Promise<Float32Array[] | null> {
  if (!texts.length) return [];
  if (app.config.embeddings.provider === "none") return null;
  const e = await getEmbedder(app);
  if (!e || !await stillSelected(app, e)) return null;
  if (e.spaces && (sourceSpaces === null || sourceSpaces?.some(id => !e.spaces!.includes(id)))) return null;
  const size = Math.max(1, Math.min(e.maxBatch ?? app.config.embeddings.batch, app.config.embeddings.batch));
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += size) {
    const rows = await encode(app, e, texts.slice(i, i + size).map(t => t.slice(0, EMBED_CHARS)), kind);
    if (!rows) return null;
    out.push(...rows);
  }
  return out;
}

/** Only the isolated process loads the local runtime. The parent keeps batching and writes. */
export async function embedLocally(app: App, texts: string[], kind: "query" | "passage") {
  const e = await getEmbedder(app, true);
  if (!e) throw new Error("向量模型不可用");
  if (kind === "passage" || texts.length !== 1) return encodeBatch(e, texts, kind, 120_000);
  const input = texts[0].slice(0, EMBED_CHARS);
  return [(await askedOnce(`${e.id}\n${kind}\n${input}`, async () => (await encodeBatch(e, [input], kind, 120_000))[0]))!];
}

/**
 * Chunk vectors nearest the query in `spaces` (all when omitted). `entrySources` (search.ts only):
 * originals a share entry lets this search read; their chunks join the same top `limit`, the rest of
 * their space does not.
 */
export async function vectorSearch(app: App, query: string, spaces: string[] | undefined, limit: number, sourceSpaces?: readonly string[] | null,
  entrySources?: readonly (EntrySource & { originalSpaceId: string })[], excludeSources?: readonly ClassRule[]) {
  if (app.config.embeddings.provider === "none") return [];
  let originals = entrySources?.length ? [...new Set(entrySources.map(s => s.originalId))] : [];
  // Chunks of a closed subclass are skipped inside the scan, so they take none of the `limit` places (search/context-off.ts).
  const opened = () => ({ ...(originals.length ? { entryOriginals: originals } : {}), ...(excludeSources?.length ? { excludeSources: [...excludeSources] } : {}) });
  if (app.config.embeddings.provider !== "local" && !testEmbedder) {
    const e = await getEmbedder(app);
    if (!e) return [];
    spaces = e.spaces ? e.spaces.filter(s => !spaces || spaces.includes(s)) : spaces;
    // A plugin sees only the spaces it was granted: an original elsewhere is left out, one inside counts as searched.
    let checked = spaces;
    if (e.spaces && entrySources?.length) {
      // An original outside the grant has no vectors from this plugin to search.
      const granted = entrySources.filter(s => e.spaces!.includes(s.originalSpaceId));
      originals = [...new Set(granted.map(s => s.originalId))];
      if (spaces && originals.length) checked = [...spaces, ...new Set(granted.map(s => s.originalSpaceId))];
    }
    if (spaces && !spaces.length && !originals.length) return [];
    const vector = await embedQuery(app, query, "query", checked, sourceSpaces);
    if (!vector) return [];
    return searchStage("vector", () => readProcess(app, "vector").request<{ chunkId: number; score: number }[]>({ op: "vector", query, spaces, limit, vector, config: { embeddings: app.config.embeddings }, ...opened() }, 30_000));
  }
  if (!testEmbedder && await storedModel(app) && await storedModel(app) !== embeddingId(app.config)) return [];
  if (!testEmbedder) return searchStage("vector", () => readProcess(app, "vector").request<{ chunkId: number; score: number }[]>({ op: "vector", query, spaces, limit, config: { embeddings: app.config.embeddings }, ...opened() }, 30_000));
  const e = await getEmbedder(app);
  if (!e) return [];
  const q = await embedQuery(app, query, "query", spaces, sourceSpaces);
  if (!q) return [];
  await vectorIndex().prepare(app, spaces);
  return await vectorIndex().search(app, q, spaces, limit, originals.length ? originals : undefined, chunkSkip(app.db, excludeSources));
}

// The order of a round. Pages and memories are few and used the most; questions are written for either of them.
// `left` is looked up when it is called: its file and this one import each other, and loading may have begun there, with nothing in it defined yet.
encodeInTurn(
  { id: "pages", label: "Wiki 页", on: () => contextActive("pages"), step: embedPendingPages, left: (app, spaces) => pendingPages(app, spaces) },
  { id: "memories", label: "记忆", on: () => contextActive("memory"), step: embedPendingMemories, left: (app, spaces) => pendingMemories(app, spaces) },
  { id: "asks", label: "问法", on: () => contextActive("pages") || contextActive("memory"), step: embedPendingAsks, left: (app, spaces) => pendingAsks(app, spaces) },
  { id: "chunks", label: "材料片段", step: embedPending, left: (app, spaces) => pendingChunks(app, spaces) },
  { id: "findings", label: "整理结果", step: embedPendingFindings, left: (app, spaces) => pendingFindings(app, spaces) },
  { id: "uses", label: "以往用过", step: embedPendingUses, left: (app, spaces) => pendingUses(app, spaces) },
);
// Taken from here, so that whoever runs them has the queues as well.
export { encodeAll, startEncoding } from "./encode-turns.ts";
