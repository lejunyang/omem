import type { Api, Run, RunEvent } from "./api";
import type { Ai } from "./chat-input";

export type Live = { id: string; text: string; phase: string; tools: string[]; model: string };
type AnswerRun = Run & { error?: string; ai?: Ai & { backendLabel?: string; modelLabel?: string } };
type Update = { type: string; runId: string; seq: number; event?: Omit<RunEvent, "seq"> };

/** SSE gives individual deltas. Persisted events fill gaps (including the initial connection and buffering proxies). */
export class ChatStream {
  private readonly controller = new AbortController();
  private readonly text = new Map<number, string>();
  private readonly tools = new Map<string, string>();
  private delta = "";
  private phase = "正在连接…";
  private model = "";
  private after = 0;
  private timer?: NodeJS.Timeout;
  private painting?: NodeJS.Timeout;
  private polling = false;
  private failures = 0;

  private readonly api: Api;
  readonly id: string;
  private readonly update: (live: Live) => void;
  private readonly finish: (run: AnswerRun, live: Live) => void;
  private readonly fail: (error: Error) => void;

  constructor(api: Api, id: string, update: ChatStream["update"], finish: ChatStream["finish"], fail: ChatStream["fail"]) {
    this.api = api;
    this.id = id;
    this.update = update;
    this.finish = finish;
    this.fail = fail;
  }

  get live(): Live {
    return {
      id: this.id, phase: this.phase, model: this.model, tools: [...this.tools.values()],
      text: [...this.text.keys()].sort((a, b) => a - b).map(seq => this.text.get(seq)).join("") + this.delta,
    };
  }

  start() {
    void this.events().catch(() => { /* Polling continues on connections without SSE. */ });
    void this.poll();
  }

  dispose() {
    this.controller.abort();
    clearTimeout(this.timer);
    clearTimeout(this.painting);
  }

  private apply(event: RunEvent) {
    const { seq, type, data } = event;
    if (type === "text-delta" && typeof data.text === "string") this.delta += data.text;
    else if (type === "text" && typeof data.text === "string" && !this.text.has(seq)) {
      this.delta = "";
      this.text.set(seq, data.text);
    } else if (type === "tool" && typeof data.title === "string") {
      const title = data.title.slice(0, 160);
      this.tools.set(String(data.id ?? seq), title);
      this.phase = data.status === "completed" || data.status === "failed" ? "正在整理回答…" : title;
    } else if (type === "status" && typeof data.text === "string") this.phase = data.text.slice(0, 160);
    else return;
    if (!this.painting) this.painting = setTimeout(() => {
      this.painting = undefined;
      this.update(this.live);
    }, 55);
  }

  private async events() {
    const { signal } = this.controller;
    const res = await this.api.response(`/api/events?run=${encodeURIComponent(this.id)}`, { signal });
    if (!res.ok || !res.body || !res.headers.get("content-type")?.startsWith("text/event-stream")) {
      await res.body?.cancel();
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let rest = "";
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) return;
        const lines = (rest + decoder.decode(value, { stream: true })).split("\n");
        rest = lines.pop()!;
        if (rest.length > 4_000_000) return;
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const e = JSON.parse(line.slice(5)) as Update;
          if (e.runId !== this.id) continue;
          if (e.type === "run-event" && e.event) this.apply({ ...e.event, seq: e.seq });
          if (e.type === "run") void this.poll();
        }
      }
    } finally {
      await reader.cancel();
    }
  }

  private async poll() {
    const { signal } = this.controller;
    if (this.polling || signal.aborted) return;
    this.polling = true;
    clearTimeout(this.timer);
    try {
      const { run, events } = await this.api.get<{ run: AnswerRun; events: RunEvent[] }>(`/api/runs/${encodeURIComponent(this.id)}?after=${this.after}`);
      if (signal.aborted) return;
      this.failures = 0;
      this.model = run.ai ? [run.ai.backendLabel ?? run.ai.profile, run.ai.modelLabel ?? run.ai.model].filter(Boolean).join(" · ") : "";
      this.phase = run.status === "queued" ? "排队中…" : "正在回答…";
      for (const event of events) {
        this.after = Math.max(this.after, event.seq);
        this.apply(event);
      }
      if (!["queued", "running"].includes(run.status)) {
        this.dispose();
        this.finish(run, this.live);
        return;
      }
      this.update(this.live);
    } catch (e) {
      if (signal.aborted) return;
      if (++this.failures >= 4) {
        this.dispose();
        this.fail(e as Error);
        return;
      }
      this.phase = "连接中断，正在重试…";
      this.update(this.live);
    } finally {
      this.polling = false;
    }
    this.timer = setTimeout(() => void this.poll(), this.failures ? 2500 : 1800);
  }
}
