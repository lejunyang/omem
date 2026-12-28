import { z } from "zod";
import { HttpError, sha256 } from "../../../core/util.ts";

export const sdkNames = ["node", "go", "python", "java", "rust", "pnpm", "yarn", "bun", "deno", "uv", "gradle", "maven"] as const;
export type SdkName = typeof sdkNames[number];
export const programs: Record<SdkName, string> = {
  node: "node", go: "go", python: "python3", java: "java", rust: "rustc", pnpm: "pnpm", yarn: "yarn",
  bun: "bun", deno: "deno", uv: "uv", gradle: "gradle", maven: "mvn",
};
export const numericVersion = /^[0-9]{1,5}(?:\.[0-9]{1,5}){0,3}$/;
const sdkVersion = z.string().regex(numericVersion);
const packageVersion = z.string().regex(/^(?:latest|\d{1,5}(?:\.\d{1,5}){0,2}(?:-[a-z0-9][a-z0-9.-]{0,48})?)$/);
const name = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/);
const reserved = new Set([
  ...Object.values(programs), "go", "gofmt", "python", "pip", "pip3", "javac", "cargo", "rustfmt", "npx", "npm", "corepack", "osdk",
  "nodejs", "git", "ssh", "sh", "bash", "zsh", "fish", "cmd", "powershell", "pwsh", "env", "sudo", "su", "doas", "omem", "codex", "claude",
  "rm", "mv", "cp", "chmod", "chown", "ln", "mkdir", "rmdir", "dd", "cat", "tar", "touch", "find", "xargs", "sed",
  "tee", "unlink", "kill", "killall", "docker", "systemctl", "defaults", "reg", "del", "erase", "for", "case",
  "time", "test", "echo", "true", "false", "exit", "cd", "alias", "scp", "ssh-keygen",
  "curl", "wget", "eval", "exec", "command", "source", "install", "apt", "apt-get", "brew", "yum", "dnf", "apk", "snap", "choco",
]);
const cli = name.refine(v => !reserved.has(v), "受保护的命令不能作为自定义工具");
const packageName = z.string().max(180).regex(/^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/);
export const needSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sdk"), name: z.enum(sdkNames), version: sdkVersion.optional(), minimum: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal("npm"), name: cli, package: packageName, version: packageVersion }).strict(),
  z.object({ kind: z.literal("plugin"), name: cli, source: z.string().regex(/^[a-z][a-z0-9-]{0,63}:[a-z][a-z0-9-]{0,31}$/), version: sdkVersion }).strict(),
  z.object({ kind: z.literal("provided"), name: cli }).strict(),
]);
export type Need = z.infer<typeof needSchema>;
export const programOf = (tool: Need) => tool.kind === "sdk" ? programs[tool.name] : tool.name;
export const specOf = (tool: Need) => tool.kind === "npm" ? `npm:${tool.package}@${tool.version}` :
  tool.kind === "plugin" ? `${tool.source}/${tool.name}@${tool.version}` : tool.kind === "sdk" && tool.version ? `${tool.name}@${tool.version}` : tool.name;
export const lockId = (need: Need) => sha256(JSON.stringify(needSchema.parse(need)));
export const setupSchema = z.object({
  manager: name, action: z.enum(["install", "i", "ci", "sync", "bootstrap"]),
  flags: z.array(z.enum(["--frozen-lockfile", "--immutable", "--frozen", "--prefer-offline", "--locked", "--offline", "--ignore-scripts", "--no-fund", "--no-audit"])).max(6).optional(),
}).strict();
export type Setup = z.infer<typeof setupSchema>;
export const commandOf = (setup: Setup) => [setup.manager, setup.action, ...(setup.flags ?? [])].join(" ");
export const standardManager = (manager: string) => ["pnpm", "yarn", "bun", "npm", "uv"].includes(manager);
export const evidenceFile = z.string().max(200).regex(/^[\w.][-+@.\w/ ]*$/).refine(file => !file.split("/").some(part => !part || part === ".." || part === "." || part === ".git"));
export const reportSchema = z.object({
  space: z.string().min(1),
  evidence: z.array(evidenceFile).min(1).max(12),
  tools: z.array(needSchema).max(12),
  setup: z.union([setupSchema, z.literal("none"), z.literal("default"), z.literal("uncertain")]),
}).strict();
export type Report = z.infer<typeof reportSchema>;

export function uniqueTools(needs: Need[]) {
  const result = new Map<string, Need>();
  for (const item of needs) {
    const need = needSchema.parse(item);
    const previous = result.get(need.name);
    if (previous && lockId(previous) !== lockId(need)) throw new HttpError(400, `${need.name} 有多种安装要求，请核对后只保留一种。`);
    result.set(need.name, need);
  }
  return [...result.values()];
}

/** A late installation can fill in a missing SDK version. It must not replace a project choice or swap the provider for a command. */
export function supplementTools(planned: Need[], requested: Need[]) {
  const all = new Map(planned.map(item => [item.name, item]));
  for (const item of uniqueTools(requested)) {
    const known = all.get(item.name);
    if (!known) { all.set(item.name, item); continue; }
    if (lockId(item) === lockId(known)) continue;
    if (known.kind === "sdk" && item.kind === "sdk") {
      if (!item.version || known.version && matchesVersion(known.version, item)) continue;
      if (!known.version || (known.minimum || !item.minimum) && matchesVersion(item.version, known)) {
        all.set(item.name, item);
        continue;
      }
    }
    throw new HttpError(409, `${item.name} 已按项目要求选择 ${specOf(known)}，本次补装不能更换来源或版本。请核对项目说明。`);
  }
  return [...all.values()];
}

export function matchesVersion(version: string, need: Need): boolean {
  if (need.kind === "provided" || !need.version || need.version === "latest") return true;
  if (!version) return false;
  if (need.kind === "sdk" && need.minimum) {
    const got = version.split(".").map(Number), want = need.version.split(".").map(Number);
    for (let i = 0; i < want.length; i++) {
      const delta = (got[i] ?? 0) - want[i];
      if (delta) return delta > 0;
    }
    return true;
  }
  return version === need.version || version.startsWith(need.version + ".");
}
