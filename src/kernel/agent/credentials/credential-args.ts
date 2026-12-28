import type { CredentialCommand } from "./credential-registry.ts";
import { commandArgsMatch } from "../commands/operation-policy.ts";

type Match = NonNullable<CredentialCommand["readOnly"]>[number];

export const uncertainArgs = "选项值与子命令有歧义，或同一选项的值冲突。请先核对帮助并去掉冲突的值，支持时可把带值选项写成 --选项=值";

/** Routing can consider a possible prefix. A static read or resource must be unambiguous. */
export function credentialArgs(args: readonly string[], command: Pick<CredentialCommand, "lead" | "subcommand" | "resource"> = {}) {
  const lead = new Set(command.lead);
  const options = new Map<string, string | true>();
  const conflicts = new Set<string>();
  // Only this copy is used for prefix matching. Plugins, rules, audit and execution always see the original argv.
  const prefix: string[] = [];
  let leading = true, malformed = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") { prefix.push(...args.slice(i)); break; }
    const flag = /^(--?)([\w-]+(?:\.[\w-]+)*)(?:=([\s\S]*))?$/.exec(arg);
    if (!flag) {
      if (!arg.startsWith("-") || arg === "-") leading = false;
      prefix.push(arg);
      continue;
    }
    const key = flag[2]!, name = flag[1]! + key;
    const inline = arg.includes("=") ? flag[3] : undefined;
    const takesValue = leading && lead.has(name + "=");
    const toggle = leading && lead.has(name);
    const next = args[i + 1];
    const separate = !toggle && inline === undefined && next !== undefined && !next.startsWith("-");
    const value = inline ?? (separate ? next! : true);
    if (options.has(key) && options.get(key) !== value) conflicts.add(key);
    options.set(key, value);
    if (takesValue && (value === true || !value)) malformed = true;
    if (takesValue && separate) i++;
    // A known switch cannot consume the next word. Both forms now occupy one option slot.
    prefix.push(takesValue || toggle ? name + "=" : arg);
  }

  const starts = (subcommand: string[] | undefined, certain: boolean) =>
    !subcommand || commandArgsMatch({ action: certain ? "allow" : "deny", subcommand }, prefix, () => false);
  function matchesRule(rule: Match, certain: boolean) {
    if (rule.args && (rule.args.length !== args.length || rule.args.some((w, i) => w !== args[i]))) return false;
    // A plugin can also vouch for an exact argv, without publishing its option grammar.
    const prove = certain && !rule.args;
    if ((prove && malformed) || !starts(command.subcommand, prove) || !starts(rule.subcommand, prove)) return false;
    return Object.entries(rule.options ?? {}).every(([key, value]) => typeof value === "boolean"
      ? value === options.has(key) : conflicts.has(key) ? !certain : options.get(key) === value);
  }
  const matches = (rule: Match) => matchesRule(rule, true);
  const possible = (rule: Match) => matchesRule(rule, false);
  // The first complete candidate controls. Never silently turn a possibly scoped call into
  // an unscoped owner fallback, or treat a guessed key as evidence of access.
  function scope() {
    for (const { match, key } of command.resource ?? []) {
      if (!possible(match)) continue;
      let conflict = Object.keys(match.options ?? {}).some(k => conflicts.has(k));
      let complete = true;
      const resource = key.replace(/\{option\.([\w-]+)\}/g, (_, k: string) => {
        if (conflicts.has(k)) conflict = true;
        const value = options.get(k);
        if (typeof value === "string" && value) return value;
        complete = false;
        return "";
      });
      if (conflict) return { resourceConflict: true };
      if (complete && resource.length <= 1024)
        return matches(match) ? { resource } : { resourceConflict: true };
    }
    return {};
  }
  return { matches, possible, ...scope() };
}
