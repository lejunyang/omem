import { setTimeout as delay } from "node:timers/promises";
import type { App } from "../../../core/app.ts";
import type { Config } from "../../../core/config.ts";
import { untilAbort } from "../../../core/util.ts";
import { SearchApiError, searchPost } from "../api.ts";
import { ReadProcessGone, SearchTimeout } from "../read-process.ts";

export type Kind = "query" | "passage";
export type EmbeddingProvider = {
  id: string;
  dimensions?: number;
  maxBatch?: number;
  maxChars?: number;
  spaces?: readonly string[];
  embed(texts: string[], kind: Kind, signal: AbortSignal): Promise<Array<number[] | Float32Array>>;
};

export function apiEmbedder(app: App, cfg: Config["embeddings"], id: string): EmbeddingProvider {
  return { id, dimensions: cfg.dimensions, maxBatch: cfg.batch, async embed(input, _kind, signal) {
    const body = await searchPost(app, cfg, "embed", "/embeddings", { model: cfg.model, input, dimensions: cfg.dimensions }, signal) as
      { data?: { index?: number; embedding: number[] }[] };
    if (!Array.isArray(body?.data)) throw new Error("响应缺少 data 数组");
    const rows = [...body.data];
    if (rows.some(r => r.index !== undefined)) {
      rows.sort((a, b) => Number(a.index) - Number(b.index));
      if (!rows.every((r, i) => r.index === i)) throw new Error("向量的 index 无效");
    }
    return rows.map(r => r.embedding);
  } };
}

const expired = () => Object.assign(new Error("向量调用超时"), { name: "TimeoutError" });
/** 服务忙不过来、超时，或者算向量的进程没了：和送的是什么无关，过一会儿再试。 */
function busy(err: unknown) {
  const status = Number((err as { status?: number }).status);
  return (err instanceof Error && err.name === "TimeoutError") || (err instanceof SearchApiError && err.retryable) || status === 429 || status >= 500
    || err instanceof SearchTimeout || err instanceof ReadProcessGone;
}

/**
 * 一段一个结果：向量，或者服务不收它的理由。整批被退回时先送一句没问题的 `probe`，连它也不收就是服务或设置的事，照样报错；
 * 收的话对半拆开，找出是哪几段。
 */
export async function encodeEach(texts: string[], probe: string, send: (texts: string[]) => Promise<Float32Array[]>): Promise<(Float32Array | Error)[]> {
  const halves = async (part: string[], why: Error): Promise<(Float32Array | Error)[]> => {
    if (part.length === 1) return [why];
    const mid = part.length >> 1, out: (Float32Array | Error)[] = [];
    for (const half of [part.slice(0, mid), part.slice(mid)]) {
      try { out.push(...await send(half)); }
      catch (err) { if (busy(err)) throw err; out.push(...await halves(half, err as Error)); }
    }
    return out;
  };
  try { return await send(texts); }
  catch (err) {
    if (busy(err)) throw err;
    await send([probe]);
    const out = await halves(texts, err as Error);
    // 拆到一半服务断了的话，后面那几段不是它不收。
    if (texts.length > 1) await send([probe]);
    return out;
  }
}

export async function encodeBatch(e: EmbeddingProvider, texts: string[], kind: Kind, timeoutMs: number) {
  // Local inference manages its queue and deadline in the read process.
  if (!e.maxBatch) {
    const signal = AbortSignal.timeout(120_000);
    return await untilAbort(signal, () => e.embed(texts, kind, signal)) as Float32Array[];
  }
  const deadline = Date.now() + timeoutMs;
  const out: Float32Array[] = [];
  for (let at = 0; at < texts.length; at += e.maxBatch) {
    if (Date.now() >= deadline) throw expired();
    const input = texts.slice(at, at + e.maxBatch).map(t => e.maxChars ? t.slice(0, e.maxChars) : t);
    const rows = await encodeOne(e, input, kind, deadline, out[0]?.length);
    out.push(...rows);
  }
  return out;
}

async function encodeOne(e: EmbeddingProvider, texts: string[], kind: Kind, deadline: number, expected?: number) {
  let rows: Array<number[] | Float32Array>;
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw expired();
    const signal = AbortSignal.timeout(remaining);
    try {
      rows = await untilAbort(signal, () => e.embed(texts, kind, signal));
      break;
    } catch (err) {
      if (!busy(err) || signal.aborted || attempt === 2 || Date.now() >= deadline) throw err;
      await delay(Math.min(50 * 2 ** attempt, Math.floor((deadline - Date.now()) / 4)));
    }
  }
  if (!Array.isArray(rows) || rows.length !== texts.length) throw new Error("向量条数与输入不符");
  const dim = expected ?? e.dimensions ?? rows[0]?.length;
  return rows.map(row => {
    if (!(Array.isArray(row) || row instanceof Float32Array) || !dim || row.length !== dim ||
        (e.dimensions && dim !== e.dimensions)) throw new Error("向量维度不符");
    const v = Float32Array.from(row);
    let sum = 0;
    for (let i = 0; i < v.length; i++) {
      if (!Number.isFinite(row[i]) || !Number.isFinite(v[i])) throw new Error("向量含无效数值");
      sum += v[i] * v[i];
    }
    const norm = Math.sqrt(sum) || 1;
    return v.map(x => x / norm);
  });
}
