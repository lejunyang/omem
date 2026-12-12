import { appendFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { toOtlp } from "../../packages/plugin-sdk/otlp.ts";
import type { TelemetryEventV1 } from "../../packages/plugin-sdk/telemetry.ts";
import type { PluginApi } from "../../src/kernel/modules/plugins/types.ts";

const DAY = 86400_000;
const files = /^(\d{4}-\d{2}-\d{2})(?:-(\d+))?\.jsonl$/;
export default function register(api: PluginApi) {
  let latest: { day: string; sequence: number; size: number } | undefined;
  let cleanedAt: number | undefined;
  let lastBatch = new Set<string>();
  api.telemetry({
    id: "export",
    events: ["run.*", "tool.*", "usage.*", "error.*", "health.*", "audit.*", "notify.*"],
    async handle(ctx, events) {
      const { url, format, authHeader, authValue, keepDays, maxFileMb } = ctx.settings;
      const destination = url ? new URL(String(url)) : null;
      if (destination && !["http:", "https:"].includes(destination.protocol)) throw new Error("接收地址只接受 http 或 https");
      const at = Date.now(), day = new Date(at).toISOString().slice(0, 10);
      await mkdir(api.dataDir, { recursive: true });
      if (cleanedAt === undefined || at - cleanedAt >= 3600_000) {
        const cutoff = new Date(Date.parse(day) - Number(keepDays) * DAY).toISOString().slice(0, 10);
        for (const file of await readdir(api.dataDir)) {
          const match = files.exec(file);
          if (match && match[1] < cutoff) await rm(join(api.dataDir, file));
        }
        cleanedAt = at;
      }
      const filename = () => join(api.dataDir, `${latest!.day}${latest!.sequence ? `-${latest!.sequence}` : ""}.jsonl`);
      if (!latest || latest.day !== day) {
        const sequences = (await readdir(api.dataDir)).flatMap(file => {
          const match = files.exec(file);
          return match?.[1] === day ? [Number(match[2] ?? 0)] : [];
        });
        latest = { day, sequence: sequences.length ? Math.max(...sequences) : 0, size: 0 };
        if (sequences.length) latest.size = (await stat(filename())).size;
      }
      const maxBytes = Number(maxFileMb) * 1024 * 1024;
      const written = new Set(events.filter(e => lastBatch.has(e.id)).map(e => e.id));
      const queued = new Set(written);
      let pending: TelemetryEventV1[] = [], text = "", bytes = 0;
      const append = async () => {
        if (!pending.length) return;
        ctx.signal.throwIfAborted();
        await appendFile(filename(), text);
        latest!.size += bytes;
        for (const e of pending) written.add(e.id);
        lastBatch = written;
        pending = []; text = ""; bytes = 0;
      };
      for (const event of events) {
        if (queued.has(event.id)) continue;
        queued.add(event.id);
        const line = JSON.stringify(event) + "\n", length = Buffer.byteLength(line);
        if (latest.size + bytes > 0 && latest.size + bytes + length > maxBytes) {
          await append(); latest.sequence++; latest.size = 0;
        }
        pending.push(event); text += line; bytes += length;
      }
      await append();
      lastBatch = written;
      if (!destination) return;
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]);
      const post = async (address: string, body: string, contentType: string) => {
        const headers = new Headers({ "Content-Type": contentType });
        if (authValue) headers.set(String(authHeader), String(authValue));
        const response = await api.fetch(address, { method: "POST", headers, body, signal });
        await response.body?.cancel();
        if (!response.ok) throw new Error(`运行数据上报请求失败：HTTP ${response.status}`);
      };
      if (format === "jsonl") {
        await post(destination.href, events.map(e => JSON.stringify(e) + "\n").join(""), "application/x-ndjson");
      } else {
        const requests = Object.entries(toOtlp(events)).map(([kind, payload]) => {
          const address = new URL(destination);
          address.pathname = address.pathname.replace(/\/+$/, "") + `/v1/${kind}`;
          return post(address.href, JSON.stringify(payload), "application/json");
        });
        const results = await Promise.allSettled(requests);
        for (const result of results) if (result.status === "rejected") throw result.reason;
      }
    },
  });
}
