import { providerTokens } from "../../../kernel/agent/ai/ai-request.ts";

// 豆包 OpenAPI 回复流的通用部分：SSE 分帧、可取消的等待，和整段重复的正文合并（doubao.ts 的 runDoubao 用）。

/** Parse one SSE stream into (event, data) frames. */
export async function* sse(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<{ event: string; data: string; id?: string }> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let ev: { event: string; data: string[]; id?: string } = { event: "message", data: [] };
  try {
    for (;;) {
      const { done, value } = await abortable(() => reader.read(), signal);
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (line === "") {
          if (ev.data.length) yield { event: ev.event, data: ev.data.join("\n"), id: ev.id };
          ev = { event: "message", data: [] };
        } else if (line.startsWith(":")) continue;
        else {
          const i = line.indexOf(":");
          const k = i < 0 ? line : line.slice(0, i);
          const v = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
          if (k === "event") ev.event = v;
          else if (k === "data") ev.data.push(v);
          else if (k === "id") ev.id = v;
        }
      }
    }
    if (ev.data.length) yield { event: ev.event, data: ev.data.join("\n"), id: ev.id };
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export const terminal = (status: string) => ["completed", "failed", "cancelled"].includes(status);
export function abortable<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work().then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
export function waitDoubao(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/**
 * A text block that is the same text twice, back to back, as one. About one reply in thirty came
 * back this way (2026-12): the whole block sent again at the end, so the answer read twice. Nobody
 * writes a whole block twice on purpose; short ones are left alone.
 */
export function unrepeated(s: string) {
  const half = s.length / 2;
  return half >= 16 && Number.isInteger(half) && s.slice(0, half) === s.slice(half) ? s.slice(0, half) : s;
}

export type Message = { id: string; role: "user" | "assistant"; status: string; reply_id?: string; items?: Item[] };
export type Item = { id: string; type: string; seq?: number; text?: string; summary?: { text: string }[]; artifact_type?: string; name?: string; document?: { url?: string }; file?: { url?: string }; link?: { url?: string }; image?: { url?: string } };

export type MessageData = (Message | { message: Message }) & { turn_status?: string };
export const unpackMessage = (data: MessageData) => "message" in data ? data.message : data;
export const turnEnded = (status?: string) => !status || status === "succeeded" || terminal(status);

/** An assistant message points back to its question. Multiple replies may share that question.
 * Older endpoints return the message directly, with no turn status and a single reply. */
export function replyReader(queryId: string, get: <T>(path: string) => Promise<T>) {
  // The final reply can arrive by stream, by polling or both. Keep a single
  // report for that reply. Prefer an explicit turn total on the question.
  const byReply = new Map<string, ReturnType<typeof providerTokens>>();
  let turn: ReturnType<typeof providerTokens>;
  function observe(id: string | undefined, payload: unknown) {
    const counts = providerTokens(payload);
    if (id && counts) byReply.set(id, counts);
  }
  async function readMessage(id: string) {
    const data = await get<MessageData>("/" + id);
    const message = unpackMessage(data);
    observe(message.id, data);
    return message;
  }
  return {
    observe,
    tokens: (id?: string) => turn ?? (id ? byReply.get(id) : undefined),
    tracking: false,
    async read(replyId?: string): Promise<Message | undefined> {
      let stored: Message | undefined;
      if (replyId && !this.tracking) {
        const data = await get<MessageData>("/" + replyId);
        stored = unpackMessage(data);
        observe(stored.id, data);
        if (stored.status !== "completed" || (!("message" in data) && !stored.reply_id)) return stored;
        this.tracking = true;
      }
      const data = await get<MessageData>("/" + queryId);
      const query = unpackMessage(data);
      if (!data.turn_status) {
        if (stored) return stored;
        if (query.reply_id) return readMessage(query.reply_id);
        if (!this.tracking && !("message" in data)) return;
      }
      this.tracking = true;
      if (!turnEnded(data.turn_status)) return;
      turn = providerTokens(data) ?? turn;
      if (data.turn_status === "failed" || data.turn_status === "cancelled") {
        return { id: replyId ?? "", role: "assistant", status: data.turn_status };
      }
      // A session can already contain another question. Never take its answer, or a prior turn's.
      const { messages } = await get<{ messages: Message[] }>("");
      // The API returns newest first. Keep artifacts from earlier messages in the same turn.
      const replies = messages.filter(m => m.role === "assistant" && m.reply_id === queryId);
      const last = replies[0];
      if (!last) return;
      observe(last.id, last);
      const result = last.items?.length || last.status !== "completed" ? last : await readMessage(last.id);
      const artifacts = replies.slice(1).reverse().flatMap(m => m.items?.filter(it => it.type === "artifact") ?? []);
      return artifacts.length ? { ...result, items: [...artifacts, ...(result.items ?? [])] } : result;
    },
  };
}
