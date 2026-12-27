/**
 * What a repository says about making prototypes in it (docs/v2/loops/ui-design.md §6.1): the repository
 * space's setting `uidesign.repoProto`. omem does not choose the repository's mock runtime; the
 * repository names the preview command that starts its dev server with mocks, how an address picks a
 * scene, where the scenes are, which folders a prototype may change, the quick check every version
 * runs, and its own skill for how prototypes are made there.
 */
import { posix } from "node:path";
import { z } from "zod";
import type { Space } from "../../../core/spaces.ts";

const glob = z.string().trim().min(1).max(300).refine((g) => !g.startsWith("/") && !g.split("/").includes(".."), "写仓库里的相对路径，不能以 / 开头或含 ..");
const globs = z.union([glob, z.array(glob).max(40)]).transform((v) => (Array.isArray(v) ? v : [v]));

export const repoProtoSchema = z.strictObject({
  /** The preview command (by its name in 预览命令) that starts the dev server with mocks. */
  command: z.string().trim().min(1).max(80).optional(),
  /** How an address picks a scene: a query `__mock=preset:{scene}` or a path part; `{scene}` is replaced. */
  sceneParam: z.string().trim().max(200).refine((s) => s.includes("{scene}"), "要含 {scene}，宿主把场景名放进这里").optional(),
  /** The scene list, or where the scene files are (globs): where the prototyper adds a scene. */
  scenes: globs.optional(),
  /** Folders a prototype may change (globs); a version touching anything else is refused. */
  paths: globs.optional(),
  /** Run on every version (type check, build). */
  quickCheck: z.string().trim().max(500).optional(),
  /** The repository's own way of making prototypes: a skill's name. */
  skill: z.string().trim().max(80).optional(),
  /** Turning a confirmed prototype into production code (loops/uidesign/protos/promote.ts): the skill and the check added to that delegation. */
  promote: z.strictObject({ skill: z.string().trim().max(80).optional(), check: z.string().trim().max(500).optional() }).optional(),
});
export type RepoProto = z.infer<typeof repoProtoSchema>;

/** The setting as stored (already checked when saved); null when the space has none. */
export function repoProtoOf(space: Pick<Space, "settings">): RepoProto | null {
  const raw = (space.settings?.uidesign as { repoProto?: unknown } | undefined)?.repoProto;
  if (raw === undefined || raw === null) return null;
  const r = repoProtoSchema.safeParse(raw);
  return r.success ? r.data : null;
}

/** Checks `uidesign.repoProto` when a space's settings are saved; returns the cleaned value. */
export function checkRepoProto(raw: unknown): RepoProto {
  const r = repoProtoSchema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Error(`uidesign.repoProto${i.path.length ? "." + i.path.join(".") : ""}：${i.message}`);
  }
  return r.data;
}

/**
 * What a repository space still lacks before a prototype can start in it, said so the person can fix
 * it: a repository with a checkout, the setting, a preview command it names, the folders. Empty: ready.
 * `commands`: the space's preview commands (agents/previews.ts previewCommands).
 */
export function repoProtoGaps(space: Space, commands: { name: string }[]): string[] {
  const out: string[] = [];
  if (space.kind !== "repo" || !space.rootPath) out.push(`空间 ${space.id} 不是关联了 Git 目录的仓库空间`);
  const raw = (space.settings?.uidesign as { repoProto?: unknown } | undefined)?.repoProto;
  if (raw === undefined || raw === null) {
    out.push("空间设置里没有 uidesign.repoProto（原型约定）：至少要 command（带 Mock 起开发服务的预览命令名）和 paths（原型可以改的目录）");
    return out;
  }
  const r = repoProtoSchema.safeParse(raw);
  if (!r.success) {
    out.push(`uidesign.repoProto 写得不对：${r.error.issues.map((i) => `${i.path.join(".") || "整体"} ${i.message}`).join("；")}`);
    return out;
  }
  const c = r.data;
  if (!c.command) out.push("uidesign.repoProto 缺 command：写“预览命令”里带 Mock 起开发服务的那一条的名字");
  else if (!commands.some((x) => x.name === c.command)) out.push(`uidesign.repoProto.command 是“${c.command}”，但空间的预览命令里没有这一条（现有：${commands.map((x) => x.name).join("、") || "没有"}）`);
  if (!c.paths?.length) out.push("uidesign.repoProto 缺 paths：原型可以改的目录（如 apps/web/src/**、mock/**）");
  return out;
}

/** Whether a repository-relative path is inside the prototype's folders. */
export function inProtoPaths(file: string, paths: string[]): boolean {
  const f = file.replace(/\\/g, "/").replace(/^\.\//, "");
  return paths.some((g) => {
    const p = g.replace(/^\.\//, "");
    if (posix.matchesGlob(f, p)) return true;
    // A folder named outright (`mock/` or `mock`) covers what is under it.
    const dir = p.replace(/\/\*\*$/, "").replace(/\/$/, "");
    return !/[*?[{]/.test(dir) && (f === dir || f.startsWith(dir + "/"));
  });
}

// ---- where a style-only delegation may change files (loops/uidesign/fix.ts) --------------------------------

/** The repository space's setting `uidesign.fixPaths`: the files a style-only delegation may change (globs or folders). */
export const fixPathsSchema = z.union([glob, z.array(glob).min(1).max(40)]).transform((v) => (Array.isArray(v) ? v : [v]));

/** Checks `uidesign.fixPaths` when a space's settings are saved; returns the cleaned value. */
export function checkFixPaths(raw: unknown): string[] {
  const r = fixPathsSchema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Error(`uidesign.fixPaths${i.path.length ? "." + i.path.join(".") : ""}：${i.message}`);
  }
  return r.data;
}

/** The setting as stored; null when the space has none (then no style-only delegation there). */
export function fixPathsOf(space: Pick<Space, "settings">): string[] | null {
  const raw = (space.settings?.uidesign as { fixPaths?: unknown } | undefined)?.fixPaths;
  if (raw === undefined || raw === null) return null;
  const r = fixPathsSchema.safeParse(raw);
  return r.success ? r.data : null;
}

// ---- the prototype workspace for standalone pages (loops/uidesign/protos/playground.ts) ---------------------------

const stateParam = z.string().trim().min(1).max(40).regex(/^[A-Za-z_][\w-]*$/, "参数名只用字母、数字、_ 和 -，字母或 _ 开头");
/** The space setting `uidesign.playground`: the repository space of the prototype workspace, or that with its options. */
export const playgroundSchema = z.union([
  z.string().trim().min(1).max(100).transform((space) => ({ space })),
  z.strictObject({
    /** The repository space of the prototype workspace. */
    space: z.string().trim().min(1).max(100),
    /** Its preview command (by name); the first of the space's preview commands when not given. */
    command: z.string().trim().min(1).max(80).optional(),
    /** The address parameter that picks a state: `state` when not given. */
    stateParam: stateParam.optional(),
    /** Run on every version (type check, build). */
    quickCheck: z.string().trim().max(500).optional(),
  }),
]);
export type Playground = { space: string; command?: string; stateParam?: string; quickCheck?: string };
export const DEFAULT_STATE_PARAM = "state";

/** Checks `uidesign.playground` when a space's settings are saved; returns the cleaned value. */
export function checkPlayground(raw: unknown): Playground {
  const r = playgroundSchema.safeParse(raw);
  if (!r.success) {
    const i = r.error.issues[0];
    throw new Error(`uidesign.playground${i.path.length ? "." + i.path.join(".") : ""}：${i.message}`);
  }
  return r.data;
}

/** What goes into the address to pick a scene: its own `value` when several scenes share one (side-by-side options), else its name. */
export const sceneValue = (s: { name: string; value?: string }) => s.value ?? s.name;

/** Where a scene opens: the page's path under the preview's base, with the scene put in by `sceneParam`. */
export function sceneAddress(base: string, path: string, scene: string, sceneParam: string | undefined): string {
  const root = base.endsWith("/") ? base : base + "/";
  const relative = path.replace(/^\/+/, "");
  if (!sceneParam) return root + relative;
  const filled = sceneParam.replaceAll("{scene}", encodeURIComponent(scene));
  if (filled.startsWith("/")) return `${root}${filled.replace(/^\/+|\/+$/g, "")}/${relative}`;
  // The page can have its own query (including another '?' in a value) and a fragment.
  const hash = relative.indexOf("#");
  const address = hash < 0 ? relative : relative.slice(0, hash);
  const fragment = hash < 0 ? "" : relative.slice(hash);
  const separator = !address.includes("?") ? "?" : /[?&]$/.test(address) ? "" : "&";
  return `${root}${address}${separator}${filled.replace(/^[?&]/, "")}${fragment}`;
}
