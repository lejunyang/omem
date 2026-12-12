import type { ProposalKind } from "./types.ts";
import { onModuleSync } from "../modules/sync.ts";

const registered = new Map<string, { moduleId: string | null; kind: ProposalKind }>();
let enabledModules = new Set<string>();
const enabledKinds = new Map<string, ProposalKind>();

function rebuild() {
  enabledKinds.clear();
  for (const [id, entry] of registered) {
    if (entry.moduleId === null || enabledModules.has(entry.moduleId)) enabledKinds.set(id, entry.kind);
  }
}

onModuleSync(enabled => {
  enabledModules = new Set(enabled.map(module => module.id));
  rebuild();
});

/** Providers register once when their implementation loads; disabled registrations are retained. */
export function registerProposalKind(moduleId: string | null, kind: ProposalKind): void {
  if (registered.has(kind.id)) throw new Error(`提议种类 ${kind.id} 登记了两次`);
  registered.set(kind.id, { moduleId, kind });
  rebuild();
}

export function findProposalKind(id: string): ProposalKind | undefined { return enabledKinds.get(id); }
export function listProposalKinds(): ProposalKind[] { return [...enabledKinds.values()]; }
