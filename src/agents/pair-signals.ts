import { createHash } from "node:crypto";

/** Only fingerprints survive the call; argument values never enter the progress snapshot. */
export function toolFingerprint(value: unknown): string {
  const normalize = (v: unknown): unknown => typeof v === "string" ? v.trim().replace(/\s+/g, " ").toLowerCase()
    : Array.isArray(v) ? v.map(normalize) : v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, normalize(x)])) : v;
  return createHash("sha256").update(JSON.stringify(normalize(value)) ?? "").digest("hex");
}
const nameOf = (name: string) => name.replace(/^omem_call → /, "").split(/__|\//).at(-1)!;
function toolInput(title: string, input: unknown) {
  let name = nameOf(title), args = input;
  const wrapped = title.startsWith("omem_call → ") || name === "omem_call";
  if (name === "omem_call") {
    const raw = input as { tool?: string; args?: unknown; arguments?: { tool?: string; args?: unknown } } | undefined;
    const inner = raw?.arguments ?? raw;
    if (typeof inner?.tool === "string") name = nameOf(inner.tool);
    args = inner?.args;
  }
  return { name, wrapped, fingerprint: args === undefined ? undefined : toolFingerprint(args) };
}
type ToolInput = ReturnType<typeof toolInput>;
type Call = ToolInput & { id?: string; host: boolean; paired?: boolean; start: number; end?: number };
const sameTool = (a: ToolInput, b: ToolInput) => a.name === b.name
  || a.name === "omem_call" && b.wrapped || b.name === "omem_call" && a.wrapped;
function updateInput(call: Call, input: ToolInput) {
  if (input.name !== "omem_call") call.name = input.name;
  call.fingerprint ??= input.fingerprint;
}
export function progressSignals(clock: () => number) {
  const recent: Call[] = [];
  const opened = new Set<string>();
  let toolCalls = 0, lastOpen = 0, planAt: number | null = null;
  const inputs: ToolInput[] = [];
  return {
    input(name: string, args: unknown) { inputs.push(toolInput(name, args)); if (inputs.length > 64) inputs.shift(); },
    event(type: string, d: { id?: string; name?: string; title?: string; status?: string; phase?: string; input?: unknown }) {
      if (type === "plan") { planAt = clock(); return; }
      if (type !== "tool" && type !== "tool-call") return;
      const host = type === "tool-call";
      const existing = !host && d.id ? recent.find(c => c.id === d.id) : undefined;
      const input = toolInput(d.name ?? d.title ?? existing?.name ?? "工具", d.input);
      const ending = host ? d.phase === "end" : d.status === "completed" || d.status === "failed";
      if (existing) {
        updateInput(existing, input);
        if (ending) existing.end = clock();
        return;
      }
      if (ending) { const c = recent.findLast(c => (c.host === host || c.paired) && sameTool(c, input) && c.end === undefined); if (c) { updateInput(c, input); c.end = clock(); } return; }
      const index = host ? inputs.findIndex(i => sameTool(i, input)) : -1;
      const normalized = index >= 0 ? inputs.splice(index, 1)[0] : input;
      // ACP and MCP describe the same in-flight call; pair once by name and overlap.
      const twin = recent.findLast(c => c.host !== host && !c.paired && sameTool(c, normalized) && c.end === undefined);
      if (twin) { twin.id ??= d.id; twin.paired = true; updateInput(twin, normalized); return; }
      recent.push({ id: d.id, ...normalized, host, start: clock() });
      if (recent.length > 64) recent.shift();
      toolCalls++;
    },
    open(refs: string[]) { for (const ref of refs) if (!opened.has(ref)) { opened.add(ref); lastOpen = toolCalls; } },
    read(window = 15) {
      const tail = recent.slice(-window), last = tail.at(-1);
      let repeated = 0;
      if (last?.fingerprint) for (const c of [...tail].reverse()) {
        if (c.name !== last.name || c.fingerprint !== last.fingerprint) break;
        repeated++;
      }
      const signals: string[] = [];
      if (repeated >= 3) signals.push(`同一个工具 ${last!.name} 带几乎相同的参数连续调用了 ${repeated} 次`);
      if (toolCalls >= window && toolCalls - lastOpen >= window) {
        signals.push(`最近 ${window} 次工具调用没有打开新的出处`);
        const searches = tail.filter(c => /search|recall/.test(c.name));
        if (searches.length >= 3 && new Set(searches.map(c => c.fingerprint).filter(Boolean)).size >= 3)
          signals.push(`最近换了 ${searches.length} 次检索说法，没有打开新的出处`);
      }
      if (planAt !== null && clock() - planAt >= 5 * 60_000) signals.push("计划已超过 5 分钟没有更新");
      return { toolCalls, signals, planAt };
    },
  };
}
