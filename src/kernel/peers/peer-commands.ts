// Fixed device commands contributed by enabled modules; each command carries its argument schema.
import type { App } from "../../core/app.ts";
import type { Command } from "./peer-exec.ts";
import { onModuleSync } from "../modules/sync.ts";

export type PeerCommandSet = {
  commands: Record<string, Command>;
  diagnostics?: Record<string, { label: string; run(app: App): unknown | Promise<unknown> }>;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints { peerCommands: PeerCommandSet }
}

export const modulePeerCommands: Record<string, Command> = {};
export const peerDiagnostics = new Map<string, NonNullable<PeerCommandSet["diagnostics"]>[string]>();

onModuleSync(enabled => {
  for (const name of Object.keys(modulePeerCommands)) delete modulePeerCommands[name];
  peerDiagnostics.clear();
  for (const m of enabled) for (const set of m.extends?.peerCommands ?? []) {
    for (const [name, command] of Object.entries(set.commands)) {
      if (Object.hasOwn(modulePeerCommands, name)) throw new Error(`多设备命令重复：${name}`);
      modulePeerCommands[name] = command;
    }
    for (const [name, diagnostic] of Object.entries(set.diagnostics ?? {})) {
      if (peerDiagnostics.has(name)) throw new Error(`多设备诊断重复：${name}`);
      peerDiagnostics.set(name, diagnostic);
    }
  }
});
