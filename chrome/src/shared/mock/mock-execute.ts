import type { MockVariant } from "./mock-set.ts";
import type { MockScriptOutput } from "./mock-script.ts";
import { applyMockPatch } from "./mock-compile.ts";

export interface MockExecution {
  output?: MockScriptOutput;
  metadata?: Pick<MockScriptOutput, "status" | "headers">;
  patchMiss: boolean;
}

export function needsUpstream(v: MockVariant): boolean {
  return v.patch !== undefined || !!v.passthrough || !!v.script;
}

export async function delayVariant(v: MockVariant, signal?: AbortSignal | null): Promise<void> {
  signal?.throwIfAborted();
  if (!v.delayMs) return;
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, v.delayMs);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** 仅在替换正文时去掉传输层的长度和编码；透传必须把原响应（包括二进制/流）直接交还。 */
export async function resolveVariant(
  v: MockVariant, upstream: { status: number; headers: Record<string, string>; text(): Promise<string> } | null,
  runScript: (original: MockScriptOutput) => Promise<MockScriptOutput | null>
): Promise<MockExecution> {
  if (v.passthrough && v.patch === undefined && !v.headers && !v.status) return { patchMiss: false };
  const headers = new Headers(upstream?.headers);
  for (const [name, val] of Object.entries(v.headers ?? {})) headers.set(name, val);
  if (v.passthrough && v.patch === undefined && upstream) {
    return { metadata: { status: v.status ?? upstream.status, headers: Object.fromEntries(headers) }, patchMiss: false };
  }
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  let body: string;
  if (v.patch !== undefined && upstream) {
    try {
      body = JSON.stringify(applyMockPatch(JSON.parse(await upstream.text()), v.patch));
    } catch { return { patchMiss: true }; }
  } else if (v.script && upstream) {
    try {
      const output = await runScript({ status: upstream.status, headers: upstream.headers, body: await upstream.text() });
      return { output: output ?? undefined, patchMiss: false };
    } catch { return { patchMiss: false }; }
  } else if (upstream) {
    body = await upstream.text();
  } else {
    body = typeof v.body === "string" ? v.body : JSON.stringify(v.body) ?? "";
  }
  if (!headers.has("content-type")) headers.set("content-type", "application/json; charset=utf-8");
  return { output: { status: v.status ?? upstream?.status ?? 200, headers: Object.fromEntries(headers), body }, patchMiss: false };
}
