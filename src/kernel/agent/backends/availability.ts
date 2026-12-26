import { sourceBackendEnabled } from "../credentials/member-models.ts";
import { backendPath } from "../../../agents/tool-cli.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { doubaoTokenExists } from "../../../adapters/backends/doubao/doubao.ts";
import { commandExists, resolveCommand } from "../host/spawn.ts";
import { backOnly, pairedIn } from "../../peers/peers.ts";
import { backOnline } from "../../peers/peer-back.ts";
import { keyOf } from "../ai/ai-keys.ts";
import { pluginBackendStatus } from "./catalog.ts";
import type { App } from "../../../core/app.ts";
import { doubaoTokenSource } from "../../../adapters/backends/doubao/doubao-auth.ts";

const available = new Map<string, boolean>();
/** Look for the commands again (after an adapter was installed, upgraded or broke halfway: agents/adapter.ts). */
export function forgetAvailability() {
  available.clear();
}
/** Without an App this only checks the installation. A live check needs an account. */
export async function backendAvailable(profile: AgentProfile, home: string, ...account: [] | [app: App, userId: string]) {
  if (profile.transport === "doubao") {
    if (!account.length) return doubaoTokenExists(home);
    const [app, userId] = account;
    return !!await doubaoTokenSource(app, userId, profile);
  }
  // Whether the device still answers is the run's to find out; unpaired, it is gone.
  // One reached only over the connection it keeps here is there while that connection is.
  if (profile.peer) {
    const p = pairedIn(home).find((x) => x.id === profile.peer!.id);
    return !!p && (!backOnly(p) || backOnline(home, p.id));
  }
  if (pluginBackendStatus(profile)?.memberModelSource && (!account.length || !await sourceBackendEnabled(account[0],profile.source??profile.id))) return false;
  if (pluginBackendStatus(profile)?.available === false) return false;
  if (profile.keyRef && !keyOf(profile.keyRef, home)) return false;
  // Two configured PATHs can name different installs. The command-only cache belongs to the service PATH.
  const path = backendPath(profile.env);
  if (Object.keys(path).length) return !!resolveCommand(profile.command, { ...process.env, ...path });
  if (!available.has(profile.command)) available.set(profile.command, commandExists(profile.command));
  return available.get(profile.command)!;
}
