import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Login and interactive shells re-read the owner's startup files, and those often put another directory
 * (a version manager's bin, ~/.local/bin) in front of PATH. An agent that runs `bash -lc …` or `zsh -lc …`
 * outside the sandbox then finds the real command before omem's wrapper, so command rules, approvals and
 * the evaluation tape all miss it (docs/v2/kernel/command-gate.md). `omem setup shell-gate` writes one marked
 * block at the end of the files each shell reads last; it only acts where omem set OMEM_COMMAND_GATE, so
 * the owner's own terminals keep their PATH. Running it again replaces the block in place.
 */

const BEGIN = "# >>> omem command gate >>>";
const END = "# <<< omem command gate <<<";
export const SHELL_GATE_BLOCK = [
  BEGIN,
  "# Written by omem (omem setup shell-gate). Keeps omem's command wrappers first in PATH inside omem agent shells only.",
  'if [ -n "${OMEM_COMMAND_GATE:-}" ] && [ -d "$OMEM_COMMAND_GATE" ]; then',
  '  case ":$PATH:" in',
  '    ":$OMEM_COMMAND_GATE:"*) ;;',
  '    *) export PATH="$OMEM_COMMAND_GATE:$PATH" ;;',
  "  esac",
  "fi",
  END,
].join("\n");

export type ShellName = "bash" | "zsh";
export type GateFile = { shell: ShellName; file: string; why: string; create: boolean };

function has(command: string) {
  try { execFileSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore", timeout: 3000 }); return true; } catch { return false; }
}

/** The startup files where the block must sit, per shell found on this machine (or configured by its files). */
export function gateFiles(home: string, shells: { bash?: boolean; zsh?: boolean } = { bash: has("bash"), zsh: has("zsh") || existsSync(join(home, ".zshrc")) }): GateFile[] {
  const out: GateFile[] = [];
  if (shells.bash) {
    // bash -l reads the first of these that exists, and only that one.
    const login = [".bash_profile", ".bash_login", ".profile"].find((f) => existsSync(join(home, f))) ?? ".profile";
    out.push({ shell: "bash", file: join(home, login), why: "bash 登录 shell，bash -lc", create: true });
    if (existsSync(join(home, ".bashrc"))) out.push({ shell: "bash", file: join(home, ".bashrc"), why: "bash 交互 shell，bash -ic", create: false });
  }
  if (shells.zsh) {
    // .zlogin is read last by a login zsh, after .zprofile and .zshrc.
    out.push({ shell: "zsh", file: join(home, ".zlogin"), why: "zsh 登录 shell，zsh -lc", create: true });
    if (existsSync(join(home, ".zshrc"))) out.push({ shell: "zsh", file: join(home, ".zshrc"), why: "zsh 交互 shell，zsh -ic", create: false });
  }
  return out;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const blockPattern = new RegExp(`${esc(BEGIN)}[\\s\\S]*?${esc(END)}`);
const blockWithSpace = new RegExp(`\\n*${esc(BEGIN)}[\\s\\S]*?${esc(END)}\\n?`);

/** Text with the block put in (replacing an older one where it was) or taken out. */
export function withBlock(text: string, on: boolean) {
  if (!on) return blockWithSpace.test(text) ? text.replace(blockWithSpace, "\n") : text;
  if (blockPattern.test(text)) return text.replace(blockPattern, SHELL_GATE_BLOCK);
  return `${text}${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}${SHELL_GATE_BLOCK}\n`;
}

export type GateChange = { file: string; why: string; action: "added" | "updated" | "unchanged" | "removed" | "absent" };

/** Write (or with `on=false` remove) the block in every startup file of `gateFiles`. */
export function applyShellGate(home: string, on: boolean, files = gateFiles(home)): GateChange[] {
  return files.map(({ file, why, create }) => {
    const exists = existsSync(file);
    if (!exists && (!on || !create)) return { file, why, action: "absent" as const };
    const before = exists ? readFileSync(file, "utf8") : "";
    const after = withBlock(before, on);
    if (after === before) return { file, why, action: on ? "unchanged" as const : "absent" as const };
    writeFileSync(file, after);
    return { file, why, action: !on ? "removed" as const : blockPattern.test(before) ? "updated" as const : "added" as const };
  });
}

export type GateProbe = { shell: ShellName; mode: "-lc" | "-ic"; ok: boolean; first: string };

/** What PATH each shell starts with when omem has set OMEM_COMMAND_GATE (no profile is edited). */
export function probeShellGate(gateDir: string, files = gateFiles(process.env.HOME ?? "")): GateProbe[] {
  const shells = [...new Set(files.map((f) => f.shell))];
  const probes: GateProbe[] = [];
  for (const shell of shells) for (const mode of ["-lc", "-ic"] as const) {
    let first = "";
    try {
      const out = execFileSync(shell, [mode, 'printf "\\036%s\\036" "$PATH"'], { env: { ...process.env, OMEM_COMMAND_GATE: gateDir }, timeout: 8000, stdio: ["ignore", "pipe", "ignore"] }).toString();
      first = (out.split("\x1e")[1] ?? "").split(":")[0] ?? "";
    } catch { first = ""; }
    probes.push({ shell, mode, ok: first === gateDir, first });
  }
  return probes;
}
