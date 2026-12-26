import { moduleDef } from "../../../kernel/tools/registry.ts";
import { z } from "zod";
import { HttpError, truncate } from "../../../core/util.ts";
import { scopeFor } from "../../../core/users.ts";
import { space, canRead, runThread } from "../../../kernel/tools/scope.ts";
import { getRun, addRunEvent } from "../../../kernel/agent/run/runs.ts";
import { pickSpaceSpec, specNameFor, spaceSpecs } from "../spec.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";

const def = moduleDef("uidesign");

def({
  name: "uidesign_fix",
  description: "在一个已有的开发分支上发起“只改样式”的交办（走查后的修复）：只改样式和组件的外观属性、不改逻辑；不做编码前检查、不写方案，评审用最轻的一档、整批只过一次。改动限定在仓库空间设置 uidesign.fixPaths 列的路径里，越界的那一轮宿主整轮回退、让编码 Agent 重做，连续两次就停下。结果放在从 branch 分出的新分支 fix/… 上，不进 branch，也不进主干；做完告诉发起的人分支名和改了什么，带了 findings 的重查一遍、过了的标“已改”。本人，和在这个仓库有“只改样式的交办”权限（uidesign.fix）的成员能用；成员发起的在沙箱里跑。",
  write: true,
  schema: z.object({
    repo_space: z.string().min(1).max(100).describe("代码仓库空间 id（要配了 uidesign.fixPaths）"),
    branch: z.string().trim().min(1).max(200).describe("要修的开发分支（本地或 origin 上的）；结果放在从它分出的 fix/… 分支上"),
    request: z.string().trim().max(6000).optional().describe("要改什么：哪个页面、哪个元素、改成什么样，越具体越好"),
    findings: z.array(z.string().min(1).max(80)).max(200).optional().describe("检查里的问题 id（uidesign_findings 列出的 ufd…）：宿主把文件、行、现在的值、期望和建议展开进任务书"),
    item_id: z.string().max(80).optional().describe("这次修改所属的事项"),
  }),
  handler: async (ctx, a) => {
    if (ctx.peer) throw new HttpError(400, "设备的外部 Agent 不能发起只改样式的交办");
    const user = ctx.userId;
    const repo = await space(ctx, a.repo_space);
    const { startFix } = await import("../fix.ts");
    const r = await startFix(ctx.app, { userId: user, repoSpace: repo, branch: a.branch, request: a.request, findings: a.findings, itemId: a.item_id, parentRunId: ctx.runId });
    return `已交办只改样式的修改，运行 ${r.runId}。工作分支 ${r.branch}（从 ${a.branch} 分出，不会动 ${a.branch} 和主干）。做完会通知发起的人分支名和改了什么${a.findings?.length ? `，并重查这 ${a.findings.length} 条问题` : ""}；进度用 read_run 查看。`;
  },
});

def({
  name: "uidesign_lint",
  description:
    "按这个空间的界面设计规范查源码（不起浏览器，几秒出结果）：样式文件（CSS、Less、SCSS、Vue 的 <style>）和组件里的内联样式、样式对象中，颜色不是 token、间距和字号字重行高不在档位里、覆盖了组件库的样式又不在规范允许的覆盖里、手写了该用组件的原生控件。默认只查这次交办相对基线改动的行（没跟踪的新文件整份查）。改了界面文件，交之前先查一遍，按每行的建议改。空间按目录用几份规范（uidesign.specs，比如 PC 端和移动端各一份）时，每个文件按自己的路径用对应的那份、结果按规范分开写，哪份都不对应的文件不查并在末尾写明。只读，不改代码。",
  schema: z.object({
    paths: z.array(z.string().min(1).max(1000)).max(50).optional().describe("只查这些文件或目录（工作区里的相对路径）；不给时查全部改动的文件"),
    base: z.string().max(200).optional().describe("和哪个提交、分支比，取改动的行；不给时用这次交办的基线"),
    all: z.boolean().optional().describe("true：paths 里的文件整份查，不只改动的行"),
    save: z.boolean().optional().describe("true：把结果存成一次检查（uidesign_findings 能读、改状态）；同一次交办再查时，忽略过的问题仍是忽略"),
  }),
  handler: async (ctx, a) => {
    if (!ctx.runId) throw new HttpError(400, "uidesign_lint 只能在运行里用");
    const art = await import("../../../kernel/agent/run/artifacts.ts");
    const me = await getRun(ctx.app, ctx.runId);
    const own = me.kind === "agent" ? (me.output.worktrees as import("../../coding/branch/worktree-index.ts").WorktreeRef[] | undefined) : undefined;
    const workId = own ? null : await art.workOf(ctx.app, ctx.runId);
    const { worktreesOf } = await import("../../coding/code.ts");
    const { workDirOf } = await import("../../coding/branch/workspaces.ts");
    const { changeBase } = await import("../../coding/branch/code-branch.ts");
    const wts = own ?? (workId ? await worktreesOf(ctx.app, workId) : []);
    const readable = await scopeFor(ctx.app, ctx.userId, ctx.spaces);
    const roots = wts.filter((w) => !readable || readable.includes(w.space)).map((w) => {
      const dir = workDirOf(w);
      let base: string | null = w.base || null;
      try {
        base = changeBase(dir, w) || base;
      } catch {
        // The base as recorded.
      }
      return { dir, space: w.space, base };
    });
    const { lintWorkspaces } = await import("../lint.ts");
    const { save, ...args } = a;
    const out = await lintWorkspaces(ctx.app, roots, args);
    if (!save || ctx.shadow) return out.text;
    // Kept as checks: one per workspace checked, by the delegation (or this run) and the workspace.
    const checks = await import("../checks.ts");
    const kept: string[] = [];
    for (const r of out.roots) {
      if (!r.result) continue;
      const target = `${workId ? `work:${workId}` : `run:${ctx.runId}`}${out.roots.length > 1 ? `@${r.space}` : ""}`;
      const findings = await checks.carryStatus(ctx.app, r.space, target, "source", r.result.findings);
      const open = findings.filter((f) => f.status === "open");
      const c = await checks.recordCheck(ctx.app, {
        spaceId: r.space, runId: ctx.runId, workId, kind: "source", target, spec: r.spec || null, by: ctx.userId, findings,
        outcome: open.some((f) => f.level === "error") ? "errors" : open.length ? "warned" : "clean", summary: { files: r.result.files, ...(r.unmatched ? { note: `另有 ${r.unmatched} 个文件没有对应的设计规范，没有查` } : {}) },
      });
      kept.push(`${c.id}${out.roots.length > 1 ? `（${r.space}）` : ""}${c.summary.ignored ? `，其中 ${c.summary.ignored} 条以前忽略过` : ""}`);
    }
    return kept.length ? `${out.text}\n\n已存成检查 ${kept.join("、")}。` : out.text;
  },
});

// Checks kept as records (docs/v2/loops/ui-design.md §8.5, loops/uidesign/checks.ts): a page check of a probe, and the findings people work through.
def({
  name: "uidesign_check",
  description: "对一个已经采好的页面快照（probe：uidesign_probe 或扩展给的句柄）按空间的界面设计规范跑页面检查，存成一次检查，返回紧凑的问题清单和检查 id（之后用 uidesign_findings 读、改状态）。给了 baseline 时再和基准逐层对照（组件、样式、布局关系、尺寸，不比像素），另存一次对照检查。基准可以是页面快照句柄、Figma 节点（figma:<文件 key>:<节点 id>，以你的 Figma 连接读）或确认过的原型版本的场景（proto:<原型 id>[:<版本>]:<场景>）。同一个对象再查时，忽略过的问题仍是忽略。空间按页面用几份规范（uidesign.specs，比如移动端 H5 单独一份）时按快照的页面地址和视口宽度选，结果第一行写用的是哪份；spec 可以指定其中一份。",
  write: true,
  schema: z.strictObject({
    probe: z.string().max(80).optional().describe("页面快照的句柄（要检查、要和基准对照的那个页面）"),
    target: z.string().max(2000).optional().describe("给这次检查的对象起名（哪个页面、哪个场景，如“退款详情 · 审核中”）；再查同一个对象时按它沿用忽略过的问题。不给时用页面地址和场景"),
    baseline: z.string().max(2000).optional().describe("对照的基准：页面快照句柄 prb…；Figma 节点 figma:<文件 key>:<节点 id> 或带 node-id 的 Figma 链接；原型 proto:<原型 id>[:<版本>]:<场景>（不写版本是确认的那一版）"),
    pairs: z.array(z.strictObject({
      expected: z.string().min(1).max(2000).describe("基准里的节点：节点 id 或选择器（Figma 是节点 id）"),
      actual: z.string().min(1).max(2000).describe("页面里的节点：节点 id 或选择器"),
    })).max(200).optional().describe("对照时人配的对应关系，一般给区域的根；存下后同一个基准对同一个页面下次自动用上。不给时用存下的"),
    rules: z.boolean().optional().describe("给了 baseline 时是否也跑页面规则检查，默认 true（两次检查各存一次）；false 只做对照"),
    spec: z.string().max(64).optional().describe("用这个空间能用的哪一份规范（规范名）；不给时按快照的页面地址和视口宽度选（空间设置 uidesign.specs），都不中用默认那份"),
  }),
  handler: async (ctx, a) => {
    if (!a.probe) throw new HttpError(400, "给 probe：页面快照的句柄（先用 uidesign_probe 采页面）");
    if (a.pairs?.length && !a.baseline) throw new HttpError(400, "pairs 是对照用的：同时给 baseline");
    const { probeInfo, readProbe } = await import("../probe/store.ts");
    const info = probeInfo(ctx.app, a.probe);
    const probe = info && readProbe(ctx.app, a.probe);
    if (!info || !probe) throw new HttpError(404, `没有页面快照 ${a.probe}`);
    const id = await space(ctx, info.space);
    const checks = await import("../checks.ts");
    const { loadSpecNamed, SpecError } = await import("../spec.ts");
    const { pageWhere } = await import("../spec-scope.ts");
    const target = a.target?.trim() || (probe.scene ? `${probe.url}#scene=${probe.scene}` : probe.url);
    const workId = ctx.runId ? await (await import("../../../kernel/agent/run/artifacts.ts")).workOf(ctx.app, ctx.runId) : null;
    // The spec by the page's address and viewport (uidesign.specs), or the one asked for.
    const chosen = a.spec?.trim() ? { name: (await pickSpaceSpec(ctx.app, id, a.spec)).name, how: "指定的" } : await (async () => {
      const c = await specNameFor(ctx.app, id, pageWhere(probe.url, probe.viewport?.[0]));
      return c ? { name: c.name, how: c.scope ? `按页面地址和视口宽度选的${c.label ? `（${c.label}）` : ""}` : "默认的" } : null;
    })();
    const specName = chosen?.name ?? null;
    const base = { spaceId: id, runId: ctx.runId, workId, target, scene: probe.scene ?? null, probeId: a.probe, spec: specName, by: ctx.userId };
    const out: string[] = [];
    if (chosen && (await spaceSpecs(ctx.app, id)).length > 1) out.push(`用的是${chosen.how}规范 ${chosen.name}。`);
    let spec: import("../types.ts").Spec | null;
    try {
      spec = specName ? loadSpecNamed(ctx.app, specName) : null;
    } catch (e) {
      if (!(e instanceof SpecError)) throw e;
      const c = await checks.recordCheck(ctx.app, { ...base, kind: a.baseline ? "compare" : "page", ...(a.baseline ? { baseline: a.baseline.trim() } : {}), outcome: "unchecked", findings: [], summary: { note: `设计规范读不了：${e.message}` } });
      return `设计规范读不了，没有检查（记为检查 ${c.id}）：${e.message}`;
    }
    if (!a.baseline || a.rules !== false) {
      if (!spec) out.push(specName ? `规范库里没有 ${specName}，没有页面检查。` : `空间 ${id} 还没有设计规范${(await spaceSpecs(ctx.app, id)).length ? "（这个页面不在任何一份的范围里）" : ""}，没有页面检查。`);
      else {
        const { checkProbe } = await import("../check/page-rules.ts");
        const r = checkProbe(probe, spec);
        const findings = await checks.carryStatus(ctx.app, id, target, "page", r.findings);
        const open = findings.filter((f) => f.status === "open");
        const more = Object.values(r.more).reduce((n, x) => n + x, 0);
        const c = await checks.recordCheck(ctx.app, {
          ...base, kind: "page", findings, outcome: open.some((f) => f.level === "error") ? "errors" : open.length ? "warned" : "clean",
          summary: { nodes: r.nodes, ...(more ? { note: `另有 ${more} 处同类问题没有逐条列出` } : {}) },
        });
        out.push(checks.checkText(c, await checks.checkFindings(ctx.app, c.id, "open")));
      }
    }
    if (a.baseline) {
      if (ctx.shadow) throw new HttpError(403, "对比运行不做对照检查");
      const { compareAndRecord, resolveBaseline } = await import("../compare-check.ts");
      const scope = await scopeFor(ctx.app, ctx.userId, ctx.spaces);
      const baseline = await resolveBaseline(ctx.app, { userId: ctx.userId, runId: ctx.runId, spaceId: id, canRead: (s) => !scope || scope.includes(s) }, a.baseline);
      const r = await compareAndRecord(ctx.app, { ...base, target: a.target?.trim() || `${target} 对照 ${baseline.key}`, actual: probe, actualId: a.probe, baseline, pairs: a.pairs, spec, specName });
      out.push(r.text);
    }
    return out.join("\n\n");
  },
});

/** `uidesign_probe` given a prototype (`<id>[:<version>][:<scene>]`): the address of that scene on its preview. */
async function protoSceneAddress(ctx: ToolContext, ref: string): Promise<{ url: string; scene: string; note: string }> {
  const parts = ref.split(":");
  const protoId = parts.shift()!;
  const version = parts.length && /^\d+$/.test(parts[0]) ? Number(parts.shift()) : undefined;
  const sceneName = parts.join(":").trim();
  const { protoConventions, readProtoHead, versionOf } = await import("../protos/index.ts");
  const p = await readProtoHead(ctx.app, ctx.userId, protoId);
  await space(ctx, await canRead(ctx, p.repoSpaceId) ? p.repoSpaceId : p.spaceId);
  const seq = version ?? p.version;
  const v = await versionOf(ctx.app, p.id, seq);
  if (!v) throw new HttpError(404, p.version ? `原型 ${p.id} 没有第 ${seq} 版` : `原型 ${p.id} 还没有交过版本，没有场景可采`);
  const scene = sceneName ? v.scenes.find((s) => s.name === sceneName) : v.scenes[0];
  if (!scene) throw new HttpError(404, `原型 ${p.id} 第 ${seq} 版没有场景 ${sceneName}；有 ${v.scenes.map((s) => s.name).join("、") || "（没有）"}`);
  if (!p.previewId) throw new HttpError(409, `原型 ${p.id} 还没有预览`);
  const cfg = await protoConventions(ctx.app, p);
  const { previewBasePath } = await import("../../../kernel/preview/previews.ts");
  const { sceneAddress, sceneValue } = await import("../protos/repo-proto.ts");
  const note = seq !== p.version ? `（注意：预览跑的是最新的第 ${p.version} 版代码，不是第 ${seq} 版）` : "";
  return { url: sceneAddress(previewBasePath(p.previewId), scene.path, sceneValue(scene), cfg?.sceneParam), scene: scene.name, note: `原型「${p.title}」第 ${seq} 版 · ${scene.title ?? scene.name}${note}：` };
}

// Page snapshots (docs/v2/loops/ui-design.md §8.3): a page read as a tree with computed styles, kept for uidesign_check.
def({
  name: "uidesign_probe",
  description: "把一个页面读成带计算样式的节点树（页面快照）并截一张可见区域的图，存下来交给 uidesign_check 做页面检查。via=browser：在本人自己的 Chrome 里（扩展，登录态和真实数据都在，页面要开着、站点在扩展名单里）；via=server：宿主用无界面浏览器打开（只能开 omem 的预览地址 /pv/<预览>/… 和本机开发服务）。不给 via 时，本人在场且扩展连着用 browser，否则 server。返回节点数、认出的组件、截图和快照句柄。",
  schema: z.strictObject({
    target: z.string().min(1).max(4000).describe("页面地址（预览可以只给 /pv/<预览>/… 路径），或原型：<原型 id>[:<版本>][:<场景>]（采那个原型预览里这个场景的页面；不写场景是第一个）"),
    selector: z.string().max(500).optional().describe("只采这一块：CSS 选择器，默认 body"),
    via: z.enum(["server", "browser"]).optional().describe("谁来打开页面"),
    viewport: z.tuple([z.number().int().min(200).max(4000), z.number().int().min(200).max(4000)]).optional().describe("via=server 时的视口宽高，默认 [1440, 900]"),
    tab: z.number().int().nonnegative().optional().describe("via=browser：采哪个标签页（browser_tabs 列出的 tabId），默认开着这个地址的那个"),
    browser: z.string().max(128).optional().describe("via=browser：连着好几个浏览器时选哪个"),
    space: z.string().max(100).optional().describe("快照算哪个空间的（认组件用它的规范），默认预览所在的空间或当前空间"),
    spec: z.string().max(64).optional().describe("认组件用这个空间能用的哪一份规范（规范名）；不给时按页面地址和视口宽度选（空间设置 uidesign.specs），都不中用默认那份"),
  }),
  handler: async (ctx, a) => {
    let pageUrl = a.target.trim();
    let protoScene: string | undefined;
    let protoNote = "";
    if (/^udp[0-9a-z]+(:|$)/.test(pageUrl)) {
      // A prototype: its preview, at one scene of a version (the dev server always runs the latest code).
      if (a.via === "browser") throw new HttpError(400, "原型由宿主打开（via=server）：本人浏览器里要采的话给场景的地址");
      const at = await protoSceneAddress(ctx, pageUrl);
      pageUrl = at.url;
      protoScene = at.scene;
      protoNote = at.note;
      a = { ...a, via: "server" };
    }
    const server = await import("../probe/server.ts");
    const browser = await import("../probe/browser.ts");
    const { loadSpecNamed, SpecError } = await import("../spec.ts");
    const { pageWhere } = await import("../spec-scope.ts");
    const userId = ctx.userId;
    const notes: string[] = [];
    // The spec that recognizes components: the one asked for, else by the page's address and viewport (uidesign.specs).
    const specOf = async (id: string, width?: number) => {
      try {
        const name = a.spec?.trim() ? (await pickSpaceSpec(ctx.app, id, a.spec)).name : (await specNameFor(ctx.app, id, pageWhere(pageUrl, width)))?.name;
        const s = name ? loadSpecNamed(ctx.app, name) : null;
        if (!s) notes.push(name ? `规范库里没有 ${name}，没有认组件` : `空间 ${id} 没有设计规范，没有认组件`);
        else if ((await spaceSpecs(ctx.app, id)).length > 1) notes.push(`认组件用的是规范 ${s.name}`);
        return s;
      } catch (e) {
        if (!(e instanceof SpecError)) throw e;
        notes.push(`设计规范读不了，没有认组件：${e.message}`);
        return null;
      }
    };
    let via = a.via;
    let target: import("../probe/server.ts").ServerTarget | null = null;
    const serverTarget = async () => (target ??= await server.resolveServerUrl(ctx.app, pageUrl, userId));
    if (!via) via = await browser.probeBrowserReady(ctx) && /^https?:/i.test(pageUrl) ? "browser" : "server";
    let probe: import("../types.ts").Probe;
    let shot: Uint8Array | null = null;
    let id: string;
    let tried = "";
    if (via === "browser") {
      id = await space(ctx, a.space);
      try {
        const got = await browser.probeInBrowser(ctx, { url: pageUrl, tabId: a.tab, browserId: a.browser, selector: a.selector, spec: await specOf(id) });
        probe = got.probe;
        shot = got.shot;
        if (got.shotNote) notes.push(got.shotNote);
      } catch (e) {
        // Chosen by default and the page is not open in the browser: the host opens it when it may.
        if (a.via || !(e instanceof server.ProbeError) || e.fault !== "open") throw e;
        tried = `本人浏览器里没有开着这一页，改由宿主打开。`;
        via = "server";
      }
    }
    if (via === "server") {
      const t = await serverTarget();
      id = await space(ctx, a.space ?? t.spaceId);
      const got = await server.captureUrl(ctx.app, pageUrl, { selector: a.selector, viewport: a.viewport, spec: await specOf(id, (a.viewport ?? server.DEFAULT_VIEWPORT)[0]), userId, ...(protoScene ? { scene: protoScene } : {}) });
      probe = got.probe;
      shot = got.shot?.data ?? null;
    }
    const { saveProbe } = await import("../probe/store.ts");
    const handle = saveProbe(ctx.app, ctx.runId, probe!, id!);
    let shotLine = "没有截图";
    if (shot && ctx.runId) {
      const { attachBytes } = await import("../../../kernel/agent/run/artifacts.ts");
      const art = await attachBytes(ctx.app, ctx.runId, shot, `probe-${handle}.png`, { source: "check", by: "host", caption: `页面快照 ${probe!.url}` });
      shotLine = `截图 ${art.url}`;
    } else if (shot) shotLine = "截了图，但不在运行里，没有存";
    const comps = new Map<string, number>();
    let nodes = 0;
    const walk = (n: import("../types.ts").ProbeNode) => {
      nodes++;
      if (n.comp) comps.set(n.comp.name, (comps.get(n.comp.name) ?? 0) + 1);
      n.children.forEach(walk);
    };
    walk(probe!.root);
    const compLine = comps.size ? `认出的组件：${[...comps].sort((x, y) => y[1] - x[1]).slice(0, 12).map(([n, k]) => `${n} ×${k}`).join("、")}` : "没有认出组件";
    return [
      `${protoNote}${tried}页面快照 ${handle}（${via === "browser" ? "本人的浏览器" : "宿主的无界面浏览器"}，${probe!.url}，视口 ${probe!.viewport.join("×")}，${nodes} 个节点）。`,
      `${compLine}；${shotLine}。`,
      probe!.note ? `说明：${probe!.note}` : "",
      notes.length ? notes.join("；") : "",
      `用 uidesign_check(probe="${handle}") 跑页面检查。`,
    ].filter(Boolean).join("\n");
  },
});

def({
  name: "uidesign_findings",
  description: "读界面检查的问题清单，或批量改问题的状态。check 给检查 id 时列出那次的问题（每条带 [id]）；不给时列出这次交办（或空间）最近的检查。update 批量改状态：fixed（改好了）、ignored（不用改，note 写理由）、open（重新打开）；ignored 加 exception=true 会同时向规范提议一条例外（不直接改规范，等有“改设计规范”权限的人接受）。评审时只读，不改状态。",
  schema: z.strictObject({
    check: z.string().max(80).optional().describe("检查 id"),
    space: z.string().max(100).optional().describe("不给 check 时：列哪个空间的检查，默认这次交办的检查或当前空间"),
    status: z.enum(["open", "fixed", "ignored"]).optional().describe("给 check 时只列这种状态的问题，默认 open"),
    update: z.array(z.strictObject({
      id: z.string().min(1).max(80).describe("问题的 id（列表里方括号里的）"),
      status: z.enum(["open", "fixed", "ignored"]),
      note: z.string().max(1000).optional().describe("备注；ignored 写为什么不用改"),
      exception: z.boolean().optional().describe("ignored 时同时提议把它记成规范的例外"),
    })).min(1).max(200).optional(),
  }),
  handler: async (ctx, a) => {
    const checks = await import("../checks.ts");
    const scope = await scopeFor(ctx.app, ctx.userId, ctx.spaces);
    if (a.update) {
      if (ctx.shadow) throw new HttpError(403, "对比运行不改问题状态");
      // A review check reads and reports (submit_review); what to fix or ignore is the people's call.
      if (ctx.tools?.has("submit_review")) throw new HttpError(403, "评审只读问题清单，不改状态：要改的写进 submit_review");
      const res = await checks.updateFindings(ctx.app, { userId: ctx.userId, runId: ctx.runId, conversationId: await runThread(ctx) }, scope, a.update);
      if (ctx.runId) await addRunEvent(ctx.app, ctx.runId, "tool-write", { name: "uidesign_findings", args: { update: a.update.map((u) => ({ id: u.id, status: u.status })) }, result: `${res.filter((r) => !r.error).length} 条已改` });
      return res.map((r) => `- ${r.id}：${r.error ? `没改（${r.error}）` : `${r.status}${r.proposal ? `，已提议例外 ${r.proposal}` : ""}`}`).join("\n");
    }
    if (a.check) {
      const c = await checks.readCheck(ctx.app, scope, a.check);
      return checks.checkText(c, await checks.checkFindings(ctx.app, c.id, a.status ?? "open"));
    }
    const workId = !a.space && ctx.runId ? await (await import("../../../kernel/agent/run/artifacts.ts")).workOf(ctx.app, ctx.runId) : null;
    const list = workId ? await checks.listChecks(ctx.app, scope, { work: workId, limit: 20 }) : await checks.listChecks(ctx.app, scope, { space: await space(ctx, a.space), limit: 20 });
    if (!list.length) return workId ? "这次交办还没有界面检查。" : "这个空间还没有界面检查。";
    return list.map((c) => `- ${c.id} ${c.createdAt.slice(0, 16)} ${c.kind === "source" ? "源码" : c.kind === "page" ? "页面" : "对照"} ${truncate(c.target, 100)}${c.taskSeq ? `（T${c.taskSeq}）` : ""}：${c.outcome}，错误 ${c.summary.error}，提醒 ${c.summary.warn}${c.summary.ignored ? `，忽略 ${c.summary.ignored}` : ""}`).join("\n");
  },
});
