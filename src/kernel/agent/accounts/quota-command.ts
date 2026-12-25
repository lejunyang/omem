import { z } from "zod";
import type { AgentProfile } from "../../../core/config.ts";
import { accountOf } from "../sandbox/sandbox.ts";
import { launch, stop } from "../host/spawn.ts";

const path = z.array(z.string().min(1)).min(1);
export const quotaCommandSchema = z.object({
  command: z.string().min(1), args: z.array(z.string()),
  /** Spent quota still permits requests, with lower queue priority. */
  soft: z.boolean().optional(),
  /** Above this load, skip the model; below it, load changes nothing for this backend. */
  skipLoadAbove: z.number().positive().optional(),
  mapping: z.object({
    items: path, model: path,
    /** Left out together by a provider without a usage window per model: only its load is read. */
    usedPercent: path.optional(), resetsAt: path.optional(), windowMinutes: z.number().positive().optional(),
    resetUnit: z.enum(["seconds", "milliseconds", "iso"]).optional(),
    loadPercent: path.optional(), queueSize: path.optional(),
    outQpm: path.optional(), totalQpm: path.optional(),
  }).strict().refine(m => m.usedPercent ? m.resetsAt && m.windowMinutes : m.loadPercent && !m.resetsAt && !m.windowMinutes,
    "mapping 要么写齐 usedPercent、resetsAt、windowMinutes，要么只写 loadPercent").optional(),
}).strict();
export type QuotaCommand = z.infer<typeof quotaCommandSchema>;

const normalizedQuotaSchema = z.object({
  plan: z.string().optional(),
  windows: z.array(z.object({
    name: z.string(), usedPercent: z.number().min(0).max(100),
    windowMinutes: z.number().positive().optional(), resetsAt: z.iso.datetime({ offset: true }).optional(),
    model: z.string().optional(), models: z.array(z.string()).optional(),
  })),
  loads: z.array(z.object({
    model: z.string().min(1), loadPercent: z.number().nonnegative().optional(),
    queueSize: z.number().nonnegative().optional(), outQpm: z.number().nonnegative().optional(), totalQpm: z.number().nonnegative().optional(),
  })).optional(),
});
export type ModelLoad = NonNullable<z.infer<typeof normalizedQuotaSchema>["loads"]>[number];
type CommandQuota = z.infer<typeof normalizedQuotaSchema>;

/** The catalog owns provider-specific commands and field mappings. */
export async function readCommandQuota(p: AgentProfile, spec: QuotaCommand, signal?: AbortSignal, timeoutMs = 20_000): Promise<CommandQuota> {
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
export function parseCommandQuota(value: unknown, spec: QuotaCommand): CommandQuota {
  const m = spec.mapping;
  if (!m) return normalizedQuotaSchema.parse(value);
  const items = z.array(z.unknown()).parse(atPath(value, m.items));
  const { usedPercent, resetsAt: resetPath, windowMinutes } = m;
  const windows = !usedPercent || !resetPath || !windowMinutes ? [] : items.flatMap(item => {
    const used = atPath(item, usedPercent);
    if (used == null) return [];
    const model = z.string().min(1).parse(atPath(item, m.model)).toLowerCase();
    const reset = atPath(item, resetPath);
    const resetsAt = m.resetUnit === "iso" ? z.string().parse(reset) : new Date(z.number().parse(reset) * ((m.resetUnit ?? "seconds") === "seconds" ? 1000 : 1)).toISOString();
    return [{ name: `${model} · ${windowMinutes}m`, model, models: [model], usedPercent: used, resetsAt, windowMinutes }];
  });
  const fields = ["loadPercent", "queueSize", "outQpm", "totalQpm"] as const;
  const loads = fields.some(k => m[k]) ? items.flatMap(item => {
    const values = Object.fromEntries(fields.flatMap(k => {
      const value = m[k] ? atPath(item, m[k]) : undefined;
      return value == null ? [] : [[k, z.number().nonnegative().parse(value)]];
    }));
    return Object.keys(values).length ? [{ model: z.string().min(1).parse(atPath(item, m.model)).toLowerCase(), ...values }] : [];
  }) : undefined;
  return normalizedQuotaSchema.parse({ windows, ...(loads ? { loads } : {}) });
}
