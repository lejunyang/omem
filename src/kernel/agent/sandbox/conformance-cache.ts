import type { App } from "../../../core/app.ts";
import { allProfiles } from "../../../core/config.ts";
import { sha256 } from "../../../core/util.ts";
import { currentRules } from "../commands/operation-policy.ts";
import { commandDeclarations } from "../credentials/credential-registry.ts";

/** A cheap check on every read. The slower scan of installed files and remembered
 * logins is shared for five minutes, but only within one set of launch settings.
 * Keep only a digest: backend arguments and environment can contain credentials. */
function inputs(app: App) {
  const { agents, security } = app.config;
  const profiles = allProfiles(app.config).filter(p => !p.peer && p.transport !== "doubao")
    .map(p => [p.id, p.source, p.transport, p.command, p.args, p.env, p.stateLayout, p.sessionHistory, p.account, p.loginDir]);
  const commands = commandDeclarations(security.protectedCommands).map(c =>
    [c.name, c.subcommand, c.install, c.state, c.stateFiles, c.loginEnv, !!c.judge, !!c.describe]);
  const rules = currentRules(app).flatMap(r => r.enabled && r.match.kind === "command" ? [[r.match, r.action]] : []);
  return sha256(JSON.stringify({
    profiles, commands, rules, protected: security.protectedCommands.map(c => c.name),
    sandbox: agents.ownSandbox, account: agents.accountIsolation, backend: agents.default,
    egress: [security.egress.mode, security.egress.inspect],
  }));
}

type State = { inputs: string; changed: boolean; fingerprint?: { at: number; value: string }; pending?: Promise<string> };
const states = new WeakMap<App, State>();

/** Identity, not just equality: A → B → A while a probe runs invalidates the mixed result.
 * A pending scan can only populate the cache of the settings it started with. */
export function matrixState(app: App): State {
  const key = inputs(app), last = states.get(app);
  if (last?.inputs === key) return last;
  const state = { inputs: key, changed: !!last };
  states.set(app, state);
  return state;
}

export function cachedFingerprint(state: State) {
  const entry = state.fingerprint;
  if (entry && Date.now() - entry.at < 5 * 60_000) return entry.value;
}

export function scanFingerprint(state: State, scan: () => Promise<string>, force: boolean) {
  if (state.pending) return state.pending;
  const saved = cachedFingerprint(state);
  if (saved && !force) return Promise.resolve(saved);
  state.pending = scan().then(value => {
    state.fingerprint = { at: Date.now(), value };
    state.changed = false;
    return value;
  }).finally(() => { state.pending = undefined; });
  return state.pending;
}
