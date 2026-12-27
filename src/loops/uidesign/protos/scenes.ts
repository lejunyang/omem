import { request } from "node:http";
import type { App } from "../../../core/app.ts";
import { getSpace } from "../../../core/spaces.ts";
import { truncate } from "../../../core/util.ts";
import type { PreviewRoute } from "../../../kernel/preview/previews.ts";
import type { PreviewShare } from "../../../kernel/preview/preview-access.ts";
import { checkProbe } from "../check/page-rules.ts";
import { carryStatus, recordCheck } from "../checks.ts";
import { repoProtoOf, sceneAddress, sceneValue, type RepoProto } from "./repo-proto.ts";
import { loadSpecNamed, SpecError, spaceSpecs, specNameFor, type SpecChoice } from "../spec.ts";
import { folderProbe } from "../spec-scope.ts";
import type { Finding, Probe, Spec } from "../types.ts";
import type { SnapshotArgs } from "./proto-args.ts";
import { type UiProto, type ProtoScene, type ProtoChecks, type ProtoVersion, versionOptions } from "./store.ts";

// ---- the screenshot and page check of a scene (B1b registers what takes them) -----------------

export type SceneShot = { data: Uint8Array; name?: string };
/** Open `url` (on this machine) as a page and read it: a screenshot, and the page as a tree with computed styles.
 * `path`: the scene's page in the app (what picks a spec among `uidesign.specs`). */
export type SceneCapture = (url: string, opts: { scene: string; protoId: string; version: number; viewport?: [number, number]; path?: string }) => Promise<{ shot?: SceneShot; probe?: Probe }>;
export let capture: SceneCapture | null = null;
/** The headless page snapshot (B1b) registers here; without one, versions are kept without screenshots. */
export function setSceneCapture(fn: SceneCapture | null) {
  capture = fn;
}
/** What takes a scene's page now (loops/uidesign/compare-migrated.ts opens production pages with it too); null when nothing does. */
export function sceneCapture(): SceneCapture | null {
  return capture;
}
export const NO_CAPTURE = "这台机器上还没有页面快照，没有截图和页面检查";

let sceneWaitMs = 120_000;
/** Tests: how long a version waits for the dev server to come up before saying the scenes were not checked. */
export function setProtoWaitForTests(ms: number | null) {
  sceneWaitMs = ms ?? 120_000;
}
export const QUICK_MS = 10 * 60_000;

/**
 * The conventions a prototype's versions are checked by: the repository's `uidesign.repoProto`, or for a
 * standalone page its own folder `protos/<id>/`, states by an address parameter, the workspace's preview command.
 */
export async function protoConventions(app: App, p: Pick<UiProto, "id" | "carrier" | "spaceId" | "repoSpaceId">): Promise<RepoProto | null> {
  const repo = await getSpace(app, p.repoSpaceId);
  if (p.carrier !== "page") return repoProtoOf(repo);
  const { previewCommands } = await import("../../../kernel/preview/previews.ts");
  const { pageConventions, playgroundOfProto } = await import("./playground.ts");
  return pageConventions(p.id, await playgroundOfProto(app, p), previewCommands(repo.settings));
}

/**
 * The spec a prototype is checked with (its repository's specs, `uidesign.specs`): by the scene's page
 * and viewport when a scoped spec covers it; else by the first of the prototype's folders
 * (`repoProto.paths`, a standalone page's own folder) a scoped spec covers; else the default one.
 */
export async function protoSpecChoice(app: App, p: Pick<UiProto, "id" | "carrier" | "spaceId" | "repoSpaceId">, page?: { path: string; width?: number }): Promise<SpecChoice | null> {
  if (page) {
    const c = await specNameFor(app, p.repoSpaceId, { page: page.path, ...(page.width ? { width: page.width } : {}) });
    if (c?.scope) return c;
  }
  if ((await spaceSpecs(app, p.repoSpaceId)).some((s) => !s.default)) {
    const cfg = await protoConventions(app, p).catch(() => null);
    for (const g of cfg?.paths ?? []) {
      const f = folderProbe(g);
      const c = f ? await specNameFor(app, p.repoSpaceId, { file: f }) : null;
      if (c?.scope) return c;
    }
  }
  return specNameFor(app, p.repoSpaceId);
}

/** That spec read (null: none, or not in the library); throws SpecError when it does not read. */
export async function loadProtoSpec(app: App, p: Pick<UiProto, "id" | "carrier" | "spaceId" | "repoSpaceId">, page?: { path: string; width?: number }): Promise<Spec | null> {
  const c = await protoSpecChoice(app, p, page);
  return c ? loadSpecNamed(app, c.name) : null;
}

/** GET a page from the dev server on this machine: its status, or why not. */
function fetchLocal(host: string, port: number, path: string): Promise<{ status?: number; error?: string }> {
  const h = host === "0.0.0.0" || host === "*" ? "127.0.0.1" : host === "::" ? "::1" : host;
  return new Promise((ok) => {
    const req = request({ host: h, port, path, method: "GET", headers: { accept: "text/html", host: `localhost:${port}` }, timeout: 15_000 }, (res) => {
      ok({ status: res.statusCode });
      res.resume();
    });
    req.on("timeout", () => req.destroy(new Error("15 秒没有响应")));
    req.on("error", (e) => ok({ error: e.message }));
    req.end();
  });
}

export const errorsOf = (fs: Finding[]) => fs.filter((f) => f.level === "error").length;

export async function checkScenes(app: App, p: UiProto, cfg: RepoProto, list: SnapshotArgs["scenes"], seq: number, runId: string): Promise<ProtoScene[]> {
  const { previewRoute } = await import("../../../kernel/preview/previews.ts");
  const { previewShare } = await import("../../../kernel/preview/preview-access.ts");
  // Where people open it: by path on the preview port, or on its own port (agents/preview-access.ts).
  const share = p.previewId ? await previewShare(app, p.previewId) : null;
  let route: PreviewRoute = p.previewId ? await previewRoute(app, p.previewId) : { state: "unknown" };
  // The dev server may still be coming up (or installing dependencies): wait a while.
  const until = Date.now() + sceneWaitMs;
  while (p.previewId && route.state === "starting" && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    route = await previewRoute(app, p.previewId);
  }
  // Each scene's spec by its page and the viewport it was taken at (a repository with a mobile spec for some pages).
  const specFor = async (path: string, width?: number): Promise<{ spec: Spec | null; note: string }> => {
    try {
      const spec = await loadProtoSpec(app, p, { path, ...(width ? { width } : {}) });
      return { spec, note: spec ? "" : "这个空间还没有设计规范，没有页面检查" };
    } catch (e) {
      if (!(e instanceof SpecError)) throw e;
      return { spec: null, note: `设计规范读不了，没有页面检查：${e.message}` };
    }
  };
  const out: ProtoScene[] = [];
  for (const s of list) {
    const scene: ProtoScene = { name: s.name, ...(s.title ? { title: s.title } : {}), path: s.path, ...(s.option ? { option: s.option } : {}), ...(s.value && s.value !== s.name ? { value: s.value } : {}), url: null, opened: null };
    scene.url = sceneLink(share, s.path, sceneValue(s), cfg.sceneParam);
    if (route.state !== "running") {
      scene.note = route.state === "starting" ? "预览还没起来，没有检查" : "预览没在跑，没有检查";
      out.push(scene);
      continue;
    }
    const address = sceneAddress(route.base, s.path, sceneValue(s), cfg.sceneParam);
    const got = await fetchLocal(route.hosts[0] ?? "127.0.0.1", route.port, address);
    scene.opened = !!got.status && got.status < 400;
    if (got.status) scene.status = got.status;
    if (!scene.opened) scene.note = got.error ? `打不开：${got.error}` : `打开返回 ${got.status}`;
    if (scene.opened && capture) {
      const host = route.hosts[0] === "::" ? "[::1]" : route.hosts[0]?.includes(":") ? `[${route.hosts[0]}]` : route.hosts[0] === "0.0.0.0" || !route.hosts[0] ? "127.0.0.1" : route.hosts[0];
      try {
        const c = await capture(`http://${host}:${route.port}${address}`, { scene: s.name, protoId: p.id, version: seq, path: s.path });
        if (c.shot) {
          const { attachBytes } = await import("../../../kernel/agent/run/artifacts.ts");
          const art = await attachBytes(app, runId, c.shot.data, c.shot.name ?? `${p.id}-v${seq}-${s.name}.png`, { source: "check", by: "host", caption: `原型「${p.title}」第 ${seq} 版 · ${s.title ?? s.name}` });
          scene.shot = { id: art.id, url: art.url };
        }
        if (c.probe) {
          // Kept: once the version is confirmed it is the baseline of a comparison (compare-check.ts).
          const probe = { ...c.probe, scene: s.name };
          const { saveProbe } = await import("../probe/store.ts");
          scene.probe = saveProbe(app, runId, probe, p.repoSpaceId);
          const { spec, note: specNote } = await specFor(s.path, probe.viewport?.[0]);
          if (spec) scene.page = await scenePageCheck(app, p, s.name, probe, scene.probe, spec, runId);
          else if (specNote) scene.note = specNote;
        }
      } catch (e) {
        scene.note = `截图或页面快照失败：${(e as Error).message}`;
      }
    }
    out.push(scene);
  }
  return out;
}

/**
 * A scene's page check, kept as a check of “this prototype, this scene” (checks.ts): what was ignored
 * on the last version stays ignored, and only what is still open counts against the version.
 */
async function scenePageCheck(app: App, p: UiProto, scene: string, probe: Probe, probeId: string, spec: Spec, runId: string): Promise<NonNullable<ProtoScene["page"]>> {
  const r = checkProbe(probe, spec);
  const target = `proto:${p.id}#scene=${scene}`;
  const findings = await carryStatus(app, p.repoSpaceId, target, "page", r.findings);
  const open = findings.filter((f) => f.status === "open");
  const more = Object.values(r.more).reduce((n, x) => n + x, 0);
  const c = await recordCheck(app, {
    spaceId: p.repoSpaceId, runId, by: p.createdBy, kind: "page", target, scene, spec: spec.name, probeId, findings,
    outcome: open.some((f) => f.level === "error") ? "errors" : open.length ? "warned" : "clean",
    summary: { nodes: r.nodes, ...(more ? { note: `另有 ${more} 处同类问题没有逐条列出` } : {}) },
  });
  return { errors: errorsOf(open), warns: open.length - errorsOf(open), nodes: r.nodes, check: c.id,
    top: open.filter((f) => f.level === "error").slice(0, 5).map((f) => `${f.rule}${f.node ? ` ${f.node}` : ""}${f.actual ? `：${f.actual}` : ""}${f.fix ? ` → ${f.fix}` : ""}`) };
}

export function checksLine(c: ProtoChecks): string {
  const quick = !c.quick ? "没有配快速检查" : c.quick.ok ? `快速检查通过（${c.quick.command}）` : `快速检查没过（${c.quick.command}，退出码 ${c.quick.code}）`;
  const lint = "skipped" in c.lint ? `源码检查：${truncate(c.lint.skipped, 80)}` : `源码检查 ${c.lint.errors} 个错误、${c.lint.warns} 个提醒`;
  const scenes = `场景 ${c.scenes.total} 个：打开 ${c.scenes.opened}${c.scenes.failed ? `，打不开 ${c.scenes.failed}` : ""}${c.scenes.unchecked ? `，没检查 ${c.scenes.unchecked}` : ""}`;
  const pages = c.pages.note ? c.pages.note : `页面检查 ${c.pages.errors} 个错误、${c.pages.warns} 个提醒（截了 ${c.pages.captured} 个场景）`;
  return [quick, lint, scenes, pages].join("；");
}

/** What the prototyper reads back: everything that failed, as it is. */
export function versionText(p: UiProto, v: ProtoVersion): string {
  const c = v.checks;
  const lines = [`已存为第 ${v.seq} 版（提交 ${v.commit.slice(0, 10)}，分支 ${p.branch}）${v.failing ? "，有没过的检查" : ""}。`, checksLine(c)];
  if (c.quick && !c.quick.ok) lines.push(`## 快速检查的输出（末尾）\n\n${c.quick.tail}`);
  if (!("skipped" in c.lint) && (c.lint.errors || c.lint.warns)) lines.push(`## 源码检查\n\n${c.lint.text}`);
  const bad = v.scenes.filter((s) => s.opened === false || s.page?.errors);
  if (bad.length) lines.push(`## 场景\n\n${bad.map((s) => `- ${s.name}（${s.path}）：${s.note ?? ""}${s.page?.errors ? ` 页面检查 ${s.page.errors} 个错误${s.page.check ? `（检查 ${s.page.check}，uidesign_findings 能读、改状态）` : ""}：${s.page.top.join("；")}` : ""}`).join("\n")}`);
  const side = versionOptions(v);
  lines.push(v.failing
    ? "有没过的检查：改不改由你决定（技能里的约定是自己最多改三轮）；改了就再交一版，确实要留的在下一版的 note 里写清理由。"
    : side.length
      ? `检查都过了。这一版并排放着 ${side.length} 种做法（${side.join("、")}），已经发出去等人选；选定后会再让你收敛成那一种，现在不用交交付说明，这一轮到此结束。`
      : "检查都过了。这一版已经发给发起人确认；确认之前记得用 uidesign_proto_handoff 交一次交付说明（做了什么、没做什么、假设的接口、和需求不一致的地方）。");
  return lines.join("\n\n");
}

/** The message in the prototype's conversation (web and Feishu): title, version, scenes and links, checks. */
/**
 * Where people open a scene of the prototype's preview: by path on the preview port, or on the preview's
 * own port (`preview.ports`) from `/`; null when it does not open by link (agents/preview-access.ts).
 */
export function sceneLink(share: PreviewShare | null, path: string, scene: string, sceneParam: string | undefined): string | null {
  return share?.url && share.origin && share.base ? `${share.origin}${sceneAddress(share.base, path, scene, sceneParam)}` : null;
}

/**
 * A prototype's versions with their scenes' links as they are now, for whoever reads it: the links kept
 * with a version are those of the day it was handed in (no preview port then, another address since). A
 * preview made before the previews' own ports were switched on gets its port here (previews.ts adoptDirectPort).
 */
export async function withSceneLinks<P extends UiProto & { versions: ProtoVersion[] }>(app: App, p: P, reqHost?: string): Promise<P> {
  if (!p.previewId || p.status === "dropped") return p;
  const { adoptDirectPort } = await import("../../../kernel/preview/previews.ts");
  const { previewShare } = await import("../../../kernel/preview/preview-access.ts");
  await adoptDirectPort(app, p.previewId);
  const share = await previewShare(app, p.previewId, reqHost);
  const cfg = await protoConventions(app, p).catch(() => null);
  return { ...p, versions: p.versions.map((v) => ({ ...v, scenes: v.scenes.map((s) => ({ ...s, url: sceneLink(share, s.path, sceneValue(s), cfg?.sceneParam) })) })) };
}

/** The line under a version's scenes: who can open the links, or why there are none. */
export function sceneLinkHint(app: App, linked: boolean): string {
  if (linked) return "场景链接要登录 omem、能看这个仓库空间才打得开；没有账号的人请发起人用 uidesign_proto_status 要一个钥匙链接。";
  if (app.config.preview?.ports) return "这个预览没有分到直通端口（看预览的状态），场景链接只能本人经 omem peer open 打开。";
  if (app.config.preview?.port) return "预览命令没有用 OMEM_PREVIEW_BASE 设基础路径，场景链接只能本人经 omem peer open 打开；开发服务认不了基础路径时，在设置里开直通端口（preview.ports）。";
  return "这台 omem 没有开预览端口（preview.port），场景链接只能本人经 omem peer open 打开。";
}

export function versionMessage(app: App, p: UiProto, v: ProtoVersion): string {
  const scene = (s: ProtoScene) => {
    const label = s.title ? `${s.title}（${s.name}）` : s.name;
    const state = s.opened === false ? "：打不开" : s.page?.errors ? `：页面检查 ${s.page.errors} 个错误` : "";
    return `- ${s.url ? `[${label}](${s.url})` : `${label} · ${s.path}`}${state}`;
  };
  const side = versionOptions(v);
  // Side by side: each way's scenes together, and one screenshot of each way.
  const shown = side.length ? side.map((o) => v.scenes.find((s) => s.option === o && s.shot)).filter((s): s is ProtoScene => !!s).slice(0, 4) : v.scenes.filter((s) => s.shot).slice(0, 3);
  const shots = shown.map((s) => `![${side.length ? `${s.option} · ` : ""}${s.title ?? s.name}](${s.shot!.url})`);
  return [
    `**原型「${p.title}」第 ${v.seq} 版**${v.failing ? "（有没过的检查）" : ""}`,
    v.note,
    side.length ? side.map((o) => `**做法：${o}**\n${v.scenes.filter((s) => s.option === o).map(scene).join("\n")}`).join("\n\n") : `场景：\n${v.scenes.map(scene).join("\n")}`,
    `检查：${checksLine(v.checks)}`,
    sceneLinkHint(app, v.scenes.some((s) => s.url)),
    ...shots,
    side.length
      ? `这一版并排放着 ${side.length} 种做法，先选一种：${p.briefId ? "设计同学在简报的卡片上选" : "对助手说留哪一种"}。选定后处理者把原型收敛成那一种，那一版再确认。`
      : `确认这一版：在卡片上点“确认这一版”（发起人${p.designer && p.designer !== p.createdBy ? "或简报里的设计同学" : ""}）。`,
  ].filter(Boolean).join("\n\n");
}
