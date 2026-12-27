/**
 * After a confirmed prototype became production code (`migrated`, loops/uidesign/protos/promote.ts), the host
 * compares the production pages with the confirmed version once (docs/v2/loops/ui-design.md §6.5, §8.4):
 * it starts the promotion delegation's workspace on the repository's prototype preview command, opens
 * each scene of the confirmed version there (the same scene addresses), reads it with the scene capture
 * prototypes use (`setSceneCapture`), compares it with the probe that version kept of the scene, keeps
 * each as a `compare` check, and says in the prototype's conversation what came out.
 *
 * Setting `uidesign.compareOnMigrated` (default on). Nothing here fails the promotion: a version
 * without probes, a workspace that is gone, a preview that does not come up, a capture that fails are
 * said as such, never thrown.
 */
import type { App } from "../../core/app.ts";
import { moduleConfig } from "../../kernel/modules/config.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { config } from "./module/data.ts";
import { OWNER } from "../../core/users.ts";
import { truncate } from "../../core/util.ts";
import { onProtoStage } from "./protos/promote.ts";
import type { ProtoScene, UiProto } from "./protos/index.ts";
import type { Spec } from "./types.ts";

/** Where the production pages are open: the address of a scene, and how to close what was opened for it. */
export type ProductionPages = { address: (scene: ProtoScene) => string; stop: () => unknown };
export type OpenProduction = (app: App, p: UiProto) => Promise<ProductionPages | { error: string }>;

let openForTests: OpenProduction | null = null;
/** Tests: replace starting the delegation's preview (the scene capture is replaced with setSceneCapture). */
export function setOpenProductionForTests(fn: OpenProduction | null) {
  openForTests = fn;
}
let waitMs = 180_000;
export function setMigratedWaitForTests(ms: number | null) {
  waitMs = ms ?? 180_000;
}

/** The delegation's workspace on the prototype preview command, until it serves pages (or why not). */
const openProduction: OpenProduction = async (app, p) => {
  if (!p.promote) return { error: "没有转正交办" };
  const { getSpace } = await import("../../core/spaces.ts");
  const { repoProtoOf, sceneAddress, sceneValue } = await import("./protos/repo-proto.ts");
  const cfg = repoProtoOf(await getSpace(app, p.repoSpaceId));
  if (!cfg?.command) return { error: "仓库的原型约定里没有预览命令（uidesign.repoProto.command）" };
  const { previewRoute, startPreview, stopPreview } = await import("../../kernel/preview/previews.ts");
  let id: string;
  try {
    id = (await startPreview(app, { run: p.promote.runId, space: p.repoSpaceId, name: cfg.command })).id;
  } catch (e) {
    return { error: `起不了转正交办工作区的预览：${(e as Error).message}` };
  }
  const stop = async () => {
    try {
      await stopPreview(app, id, "转正后的自动对照做完了", "stopped");
    } catch {
      // Already gone.
    }
  };
  const until = Date.now() + waitMs;
  let route = await previewRoute(app, id);
  while (route.state === "starting" && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1000));
    route = await previewRoute(app, id);
  }
  if (route.state !== "running") {
    await stop();
    return { error: route.state === "starting" ? `转正交办工作区的预览 ${Math.round(waitMs / 60_000)} 分钟内没起来` : `转正交办工作区的预览没起来${route.state === "ended" && route.reason ? `：${route.reason}` : ""}` };
  }
  const h = route.hosts[0];
  const host = !h || h === "0.0.0.0" ? "127.0.0.1" : h === "::" ? "[::1]" : h.includes(":") ? `[${h}]` : h;
  const r = route;
  return { address: (s) => `http://${host}:${r.port}${sceneAddress(r.base, s.path, sceneValue(s), cfg.sceneParam)}`, stop };
};

/**
 * Compare the production pages of a migrated prototype with its confirmed version, keep the checks and
 * say it in the prototype's conversation. Returns what was said (also when it could not compare).
 */
export async function compareMigrated(app: App, p: UiProto): Promise<string> {
  const { versionOf, say, sceneCapture } = await import("./protos/index.ts");
  const v = p.confirmedVersion ? await versionOf(app, p.id, p.confirmedVersion) : null;
  const tell = async (text: string) => {
    await say(app, p, text, { uidesignProto: p.id, stage: "migrated", compare: true }).catch(() => {});
    return text;
  };
  const head = `原型「${p.title}」转成正式代码后的自动对照`;
  if (!v) return tell(`${head}：找不到确认的版本，没有对照。`);
  if (p.promote && p.promote.version !== v.seq) return tell(`${head}：转正交办不属于第 ${v.seq} 版，没有对照。`);
  const scenes = v.scenes.filter((s) => s.probe);
  if (!scenes.length) return tell(`${head}：确认的第 ${v.seq} 版没有存页面快照（出这一版时这台机器没采到页面），没法自动对照；可以在正式代码的预览上用 uidesign_probe 采页面，再对着 Figma 节点或之后的版本对照。`);
  const capture = sceneCapture();
  if (!capture) return tell(`${head}：这台机器上没有页面快照（宿主的无界面浏览器），没法自动对照。`);
  const opened = await (openForTests ?? openProduction)(app, p);
  if ("error" in opened) return tell(`${head}：${opened.error}，没有自动对照。转正本身不受影响；之后可以起正式代码的预览，用 uidesign_probe 采页面、uidesign_check(baseline="proto:${p.id}:${v.seq}:<场景>") 对照。`);
  const { SpecError } = await import("./spec.ts");
  const { loadProtoSpec } = await import("./protos/index.ts");
  const { saveProbe } = await import("./probe/store.ts");
  const { compareAndRecord, resolveBaseline } = await import("./compare-check.ts");
  const notes = new Set<string>();
  // Each scene by its own spec (the page and viewport, then the prototype's folders: protos.ts protoSpecChoice).
  const specOf = async (path: string, width?: number): Promise<Spec | null> => {
    try {
      return await loadProtoSpec(app, p, { path, ...(width ? { width } : {}) });
    } catch (e) {
      if (!(e instanceof SpecError)) throw e;
      notes.add(`设计规范读不了（${e.message}），按默认容差比`);
      return null;
    }
  };
  const lines: string[] = [];
  let errors = 0, warns = 0;
  const checks: string[] = [];
  try {
    for (const s of scenes) {
      const label = s.title ? `${s.title}（${s.name}）` : s.name;
      try {
        const got = await capture(opened.address(s), { scene: s.name, protoId: p.id, version: v.seq, path: s.path });
        if (!got.probe) {
          lines.push(`- ${label}：没采到页面`);
          continue;
        }
        const actual = { ...got.probe, scene: s.name };
        const actualId = saveProbe(app, p.promote?.runId ?? null, actual, p.repoSpaceId);
        const spec = await specOf(s.path, actual.viewport?.[0]);
        const baseline = await resolveBaseline(app, { userId: OWNER, runId: p.promote?.runId ?? null, spaceId: p.repoSpaceId, canRead: () => true }, `proto:${p.id}:${v.seq}:${s.name}`);
        const out = await compareAndRecord(app, {
          spaceId: p.repoSpaceId, runId: p.promote?.runId ?? null, workId: p.promote?.runId ?? null, by: "host",
          target: `proto:${p.id}#scene=${s.name}@code`, actual, actualId, baseline, spec, specName: spec?.name ?? null,
        });
        const sm = out.check.summary;
        errors += sm.error;
        warns += sm.warn;
        checks.push(out.check.id);
        lines.push(`- ${label}：${sm.error} 个错误、${sm.warn} 个提醒${sm.design ? `、${sm.design} 处可能是设计稿要改` : ""}（检查 ${out.check.id}）`);
      } catch (e) {
        lines.push(`- ${label}：没对照成：${truncate((e as Error).message, 200)}`);
      }
    }
  } finally {
    await opened.stop();
  }
  const total = checks.length
    ? `对照了 ${checks.length} 个场景，共 ${errors} 个错误、${warns} 个提醒。`
    : "一个场景也没对照成。";
  return tell([
    `${head}（对着确认的第 ${v.seq} 版）：${total}`,
    lines.join("\n"),
    [...notes].join("\n"),
    checks.length ? `问题清单用 uidesign_findings(check=…) 看和改状态（之后的检查页也会列出）；忽略掉的问题，下次对照同一个场景时仍是忽略。` : "",
  ].filter(Boolean).join("\n\n"));
}

let watching = false;
/** Listen for `migrated` (once per process): compare unless the setting is off. Failures are logged, never thrown. */
export function watchMigratedCompare(app?: App) {
  void app;
  if (watching) return;
  watching = true;
  onProtoStage(async (a, p, record) => {
    if (record.stage !== "migrated" || !moduleEnabled("uidesign") || !moduleConfig(a, "uidesign", config.schema).compareOnMigrated) return;
    try {
      await compareMigrated(a, p);
    } catch (e) {
      console.warn(`[omem] 原型转正后的自动对照失败：${(e as Error).message}`);
    }
  });
}
