import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../core/git.ts";
import { HttpError, json, sha256 } from "../../../core/util.ts";
import { commandOf, numericVersion, programOf, reportSchema, sdkNames, setupSchema, standardManager, uniqueTools,
  type Need, type Report, type SdkName, type Setup } from "./recipe.ts";

const guides = /^(?:(?:AGENTS|CLAUDE|CONTRIBUTING|README|DEVELOPMENT|INSTALL)(?:[.-][\w-]+)*\.md|\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|docs\/(?:development|install|setup|getting-started)\.md)$/i;
const manifests = /^(?:\.?osdk\.(?:toml|lock)|\.tool-versions|\.nvmrc|\.(?:node|go|python|java|ruby)-version|(?:bun|yarn)\.lockb?|pnpm-(?:lock|workspace)\.yaml|package(?:-lock)?\.json|go\.(?:work|mod|sum)|pyproject\.toml|requirements\.txt|uv\.lock|poetry\.lock|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|pom\.xml|(?:settings|build)\.gradle(?:\.kts)?|gradlew|mvnw|Makefile|Dockerfile|\.?[\w-]+(?:\.config)?\.(?:json|ya?ml|toml))$/;
const locks = /^(?:yarn\.lock|pnpm-lock\.yaml|package-lock\.json|bun\.lockb?|poetry\.lock|uv\.lock|go\.sum|osdk\.lock|Cargo\.lock)$/;
const projectFiles = /^(?:\.?osdk\.toml|\.tool-versions|\.nvmrc|\.(?:node|go|python|java)-version|package\.json|go\.(?:work|mod)|pyproject\.toml|requirements\.txt|Cargo\.toml|rust-toolchain(?:\.toml)?|pom\.xml|(?:settings|build)\.gradle(?:\.kts)?|gradlew|mvnw)$/;
const versionFiles = { ".nvmrc": "node", ".node-version": "node", ".go-version": "go", ".python-version": "python", ".java-version": "java", "rust-toolchain": "rust" } as const;
const alias: Record<string, string> = { golang: "go", nodejs: "node", python3: "python", jdk: "java", rustc: "rust" };
export type Project = {
  key: string; files: Map<string, string>; names: string[]; tools: Need[]; declared?: string; configured: string; fallback: string | null;
  inspect: boolean; custom: string[];
};
export type Plan = { key: string; tools: Need[]; command: string | null; origin: "configured" | "agent" | "declaration" | "lock" | "none";
  evidence: string[]; setup?: Setup };

/** Identify the executable of a simple install with optional environment assignments.
 * The configured command remains opaque otherwise. No values from the assignments are evaluated here. */
export function installer(command: string) {
  if (command.length > 4096) return;
  const match = /^((?:[a-zA-Z_][a-zA-Z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[-+\w./:@]+)[ \t]+)*)([a-z][a-z0-9_-]{0,47})[ \t]+(?:i|install|ci|bootstrap|sync)(?:[ \t]+[-+\w./:@=]+)*$/.exec(command.trim());
  if (!match) return;
  // Never put environment assignments, positional arguments or free-form option values on a card.
  const [manager, action, ...flags] = command.trim().slice(match[1].length).split(/[ \t]+/);
  const known = setupSchema.safeParse({ manager, action, flags });
  const display = known.success ? commandOf(known.data) : `${manager} ${action} …`;
  return { name: manager, offset: match[1].length, path: /(?:^|\s)PATH=/.test(match[1]), display };
}

function declarations(files: Map<string, string>) {
  const sdks = new Map<string, Need>();
  const text = (name: string) => files.get(name) ?? "";
  const add = (raw: string, version?: string, minimum = false) => {
    const name = (Object.hasOwn(alias, raw) ? alias[raw] : raw) as SdkName;
    const v = version?.replace(/^v/, "");
    if (!sdkNames.includes(name) || sdks.has(name) || v && !numericVersion.test(v)) return;
    sdks.set(name, { kind: "sdk", name, ...(v && { version: v }), ...(minimum && { minimum }) });
  };
  for (const file of ["osdk.toml", ".osdk.toml"]) {
    let section = "";
    for (const line of text(file).split(/\r?\n/)) {
      const part = line.match(/^\s*\[([^\]]+)\]/);
      if (part) section = part[1];
      const entry = line.match(/^\s*["']?([a-z0-9]+)["']?\s*=\s*(?:\{\s*version\s*=\s*)?["']=?v?([\d.]+)["']/);
      if (section === "tools" && entry) add(entry[1], entry[2]);
    }
  }
  for (const line of text(".tool-versions").split(/\r?\n/)) {
    const [name, version] = line.trim().split(/\s+/);
    if (version) add(name, version);
  }
  for (const [file, name] of Object.entries(versionFiles)) if (text(file).trim()) add(name, text(file).trim());
  const go = text("go.work") || text("go.mod");
  if (go) {
    const pinned = go.match(/^\s*toolchain\s+go([\d.]+)/m)?.[1];
    add("go", pinned ?? go.match(/^\s*go\s+([\d.]+)/m)?.[1], !pinned);
  }
  const manifest = json<{ packageManager?: unknown; engines?: { node?: unknown }; volta?: { node?: unknown } } | null>(text("package.json"), null);
  const declared = typeof manifest?.packageManager === "string" ? manifest.packageManager.split("+")[0] : undefined;
  const engine = manifest?.volta?.node ?? manifest?.engines?.node;
  if (typeof engine === "string") {
    const m = engine.match(/^\s*(>=|=|\^|~)?\s*v?(\d+(?:\.\d+){0,2})(?:\.x)?\s*$/);
    if (m) add("node", m[1] === "^" ? m[2].split(".")[0] : m[1] === "~" ? m[2].split(".").slice(0, 2).join(".") : m[2], m[1] === ">=");
  }
  const python = text("pyproject.toml").match(/requires-python\s*=\s*["'](>=|==)?\s*([\d.]+)/)?.slice(1);
  if (python) add("python", python[1], python[0] === ">=");
  const rust = text("rust-toolchain.toml").match(/^\s*channel\s*=\s*["']([\d.]+)["']/m);
  if (rust) add("rust", rust[1]);
  const java = text("pom.xml").match(/<(?:java.version|maven.compiler.release)>(\d+)</) ?? (text("build.gradle") + text("build.gradle.kts")).match(/JavaLanguageVersion\.of\((\d+)\)/);
  if (java) add("java", java[1]);
  return { tools: [...sdks.values()], declared };
}

/** Only regular tracked project files are evidence. Never follow a repository link into a home or login folder. */
export function readProject(dir: string, configured: string, fallback: string | null): Project {
  const root = realpathSync(dir);
  const listing = git(root, ["ls-files", "-s", "-z", "--", ":(top,glob)*", ".github/workflows", "docs", ":(glob)**/package.json", ":(glob)**/go.mod", ":(glob)**/*lock*"]);
  if (!listing.ok) throw new HttpError(409, "工作区无法列出仓库文件。");
  const files = new Map<string, string>(), entries: string[] = [], names: string[] = [];
  let bytes = 0;
  for (const row of listing.stdout.split("\0")) {
    const file = row.split("\t")[1];
    if (!file || !row.startsWith("100") || !/^[\w.+@ /-]+$/.test(file)) continue;
    const directory = file.includes("/");
    if (!guides.test(file) && !manifests.test(file) && !/(?:^|\/)(?:package\.json|go\.mod|[^/]*lock[^/]*)$/.test(file)) continue;
    entries.push(row);
    if (directory && !guides.test(file)) continue;
    names.push(file);
    if (locks.test(file)) continue;
    const path = join(root, file);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || realpathSync(path) !== path || stat.size > 512 * 1024 || bytes + stat.size > 4 * 1024 * 1024) continue;
      const data = readFileSync(path, "utf8");
      bytes += stat.size;
      entries.push(sha256(data));
      files.set(file, data);
    } catch { /* An absent file cannot substantiate an installation request. */ }
  }
  const { tools, declared } = declarations(files);
  const named = configured.trim();
  const custom = new Set<string>();
  for (const [file, data] of files) if (guides.test(file) || file === "package.json") {
    for (const match of data.matchAll(/(?:^|\n|[`"']|&&\s*|\brun:\s*)\s*([a-z][a-z0-9_-]{0,47})[ \t]+(?:install|i|bootstrap|sync)\b/g)) {
      if (!standardManager(match[1]) && !["pip", "pip3", "cargo", "go", "osdk", "make", "brew", "apt", "apt-get", "apk", "yum", "dnf", "choco"].includes(match[1])) custom.add(match[1]);
    }
  }
  const build = custom.size > 0 || names.some(f => projectFiles.test(f) || locks.test(f));
  const declaredCustom = !!declared && !/^(?:npm|pnpm|bun|yarn)@[\d.]+$/.test(declared);
  const entry = installer(named);
  const inspect = named ? !!entry && !standardManager(entry.name) && build :
    build && (names.some(f => guides.test(f)) || declaredCustom || custom.size > 0 || names.includes("package.json") ||
      names.some(f => /^(?:\.?osdk\.toml|Makefile|Dockerfile|pyproject\.toml|pom\.xml|.*\.gradle(?:\.kts)?)$/.test(f)));
  const key = sha256(JSON.stringify([4, named, fallback, entries]));
  return { key, files, names, tools, configured: named, declared, fallback, inspect, custom: [...custom] };
}

export function planFor(project: Project, input?: Report): Plan {
  const report = input && reportSchema.parse(input);
  if (project.inspect && !report) throw new HttpError(409, "需要先核对项目的工具和安装说明。");
  const evidence = report?.evidence ?? [];
  if (evidence.some(file => !project.names.includes(file))) throw new HttpError(400, "请引用仓库中登记的项目文件。");
  if (report?.setup === "uncertain") throw new HttpError(409, "项目的安装说明有冲突，请在仓库空间指定准备命令。");
  const setup = typeof report?.setup === "object" ? report.setup : undefined;
  const explicit = project.configured;
  const declared = project.declared?.match(/^(pnpm|yarn|npm|bun)@(\d+(?:\.\d+){0,2})$/);
  const useDefault = !explicit && (!report || report.setup === "default");
  if (useDefault && (project.custom.length || project.declared && !declared)) throw new HttpError(400, "项目可能有专用管理器，请核对安装命令，不能直接按锁文件安装。");
  const auto = declared ? (project.fallback?.startsWith(declared[1] + " ") ? project.fallback : `${declared[1]} install`) : project.fallback;
  const command = explicit ? explicit === "none" ? null : explicit : setup ? commandOf(setup) : useDefault ? auto : null;
  const manager = command && installer(command)?.name;
  const pinned = project.declared?.match(/^((?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*)@(\d+\.\d+\.\d+(?:-[a-z0-9][a-z0-9.-]*)?)$/);
  const tools = uniqueTools(report?.tools ?? []);
  for (const need of project.tools) {
    const index = tools.findIndex(t => t.name === need.name);
    if (index === -1) tools.push(need);
    else if (need.kind === "sdk" && need.version && !need.minimum) tools[index] = need;
  }
  const text = evidence.map(f => project.files.get(f)).filter(Boolean).join("\n");
  if (!explicit && (project.custom.length || project.declared && !declared) && report?.setup === "none") throw new HttpError(400, "项目写明了专用安装命令，请先核对。");
  if (setup && !explicit) {
    const documented = new RegExp(`(?:^|[^A-Za-z0-9_./-])${setup.manager}[ \\t]+${setup.action}(?![A-Za-z0-9_-])`, "m");
    if (!documented.test(text) && (!standardManager(setup.manager) || declared?.[1] !== setup.manager))
      throw new HttpError(400, "引用的项目说明里没有这条安装命令。");
    if (project.custom.length && standardManager(setup.manager)) throw new HttpError(400, "项目另有专用安装命令，请先确认项目规范。");
  }
  if (manager && standardManager(manager) && !explicit && pinned && !standardManager(pinned[1]))
    throw new HttpError(400, "packageManager 指定了专用管理器，不能改用底层包管理器。");
  if (manager && !standardManager(manager) && (setup || project.inspect) && !tools.some(item => item.kind !== "sdk" && programOf(item) === manager))
    throw new HttpError(400, "请说明专用管理器来自哪个软件包，已预装的工具填 provided。");
  if (manager && pinned && !standardManager(pinned[1]) && !standardManager(manager)) {
    const match = tools.find(t => t.name === manager);
    if (!match || match.kind === "provided" || match.kind === "sdk" || match.kind === "npm" && match.package !== pinned[1])
      throw new HttpError(400, "请按 packageManager 声明的包名和版本报告项目管理器。");
    match.version = pinned[2];
  }
  if (manager && ["pnpm", "yarn", "bun", "uv"].includes(manager)) {
    const selected = tools.find(t => t.name === manager);
    const version = declared?.[1] === manager ? declared[2] : undefined;
    if (!selected) tools.push({ kind: "sdk", name: manager as SdkName, ...(version && { version }) });
    else if (version && selected.kind === "sdk") {
      selected.version = version;
      delete selected.minimum;
    }
  }
  if ((manager === "npm" || tools.some(t => t.kind === "npm" || ["pnpm", "yarn"].includes(t.name))) && !tools.some(t => t.name === "node"))
    tools.unshift({ kind: "sdk", name: "node" });
  for (const need of tools) {
    if (need.kind === "plugin" && !text.includes(need.name)) throw new HttpError(400, "请引用要求此工具的项目说明。");
    if (need.kind === "npm" && (!text.includes(need.package) || !text.includes(need.name))) throw new HttpError(400, "请给出写明工具名和软件包名的项目说明。");
  }
  return { key: project.key, command, tools, evidence, ...(setup && !explicit && { setup }),
    origin: explicit ? "configured" : !useDefault ? "agent" : declared ? "declaration" : command ? "lock" : "none" };
}
