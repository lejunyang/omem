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

const permanent: (() => ProposalKind[])[] = [];
/**
 * The kinds that are always there, named by the assembly (src/app/proposal-code.ts). They are read at the
 * first lookup, not here: the assembly loads with the module code, and a provider's own imports can reach
 * it while that provider is still loading.
 */
export function registerPermanentProposalKinds(load: () => ProposalKind[]): void { permanent.push(load); }
function settle() {
  while (permanent.length) for (const kind of permanent.shift()!()) registerProposalKind(null, kind);
}

export function findProposalKind(id: string): ProposalKind | undefined { settle(); return enabledKinds.get(id); }
export function listProposalKinds(): ProposalKind[] { settle(); return [...enabledKinds.values()]; }
