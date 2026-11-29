import { z } from "zod";
import type { AgentProfile } from "../core/config.ts";
import type { QuotaWindow } from "./quota.ts";
import { accountOf } from "./sandbox.ts";
import { launch, stop } from "./spawn.ts";

const path = z.array(z.string().min(1)).min(1);
export const quotaCommandSchema = z.object({
  command: z.string().min(1), args: z.array(z.string()),
  mapping: z.object({
    items: path, model: path, usedPercent: path, resetsAt: path,
    resetUnit: z.enum(["seconds", "milliseconds", "iso"]).default("seconds"),
    windowMinutes: z.number().positive(),
  }).strict().optional(),
}).strict();
export type QuotaCommand = z.infer<typeof quotaCommandSchema>;

const normalizedQuotaSchema = z.object({
  plan: z.string().optional(),
  windows: z.array(z.object({
    name: z.string(), usedPercent: z.number().min(0).max(100),
    windowMinutes: z.number().positive().optional(), resetsAt: z.iso.datetime({ offset: true }).optional(),
    model: z.string().optional(), models: z.array(z.string()).optional(),
  })),
});

/** The catalog owns provider-specific commands and field mappings. */
export async function readCommandQuota(p: AgentProfile, spec: QuotaCommand, signal?: AbortSignal, timeoutMs = 20_000): Promise<{ plan?: string; windows: QuotaWindow[] }> {
  const account = accountOf(p);
  const child = launch(spec.command, spec.args, { cwd: account?.home ?? process.cwd(), env: p.env, sandbox: account });
  try {
    return await new Promise((resolve, reject) => {
      let out = "";
      const fail = (err: Error) => { cleanup(); stop(child); reject(err); };
      const onAbort = () => fail(new Error("CANCELLED"));
      const timer = setTimeout(() => fail(new Error("额度读取命令没有及时回答")), timeoutMs);
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      child.stdin.end();
      child.stderr.resume();
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        if (out.length > 1024 * 1024) fail(new Error("额度读取命令输出过大"));
      });
      child.once("error", err => { cleanup(); reject(err); });
      child.once("close", code => {
        cleanup();
        if (code !== 0) return reject(new Error(`额度读取命令退出（${code}），请检查后端登录`));
        try {
          const parsed = parseCommandQuota(JSON.parse(out), spec);
          resolve({ ...parsed, windows: parsed.windows.map(w => ({ ...w, ...(w.model ? { model: w.model.toLowerCase() } : {}), ...(w.models ? { models: w.models.map(m => m.toLowerCase()) } : {}) })) });
        } catch { reject(new Error("额度读取命令应输出 { windows: QuotaWindow[] } JSON")); }
      });
    });
  } finally { stop(child); }
}

const atPath = (value: unknown, keys: string[]): unknown => keys.reduce<unknown>((v, k) => v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined, value);

/** Null usage means the provider has no window for that model; a model name is never guessed. */
export function parseCommandQuota(value: unknown, spec: QuotaCommand): { plan?: string; windows: QuotaWindow[] } {
  const m = spec.mapping;
  if (!m) return normalizedQuotaSchema.parse(value);
  const items = z.array(z.unknown()).parse(atPath(value, m.items));
  const windows = items.flatMap(item => {
    const used = atPath(item, m.usedPercent);
    if (used == null) return [];
    const model = z.string().min(1).parse(atPath(item, m.model)).toLowerCase();
    const reset = atPath(item, m.resetsAt);
    const resetsAt = m.resetUnit === "iso" ? z.string().parse(reset) : new Date(z.number().parse(reset) * (m.resetUnit === "seconds" ? 1000 : 1)).toISOString();
    return [{ name: `${model} · ${m.windowMinutes}m`, model, models: [model], usedPercent: used, resetsAt, windowMinutes: m.windowMinutes }];
  });
  return normalizedQuotaSchema.parse({ windows });
}
