import { extensions } from "../modules/extension-points.ts";
import { isAbsolute, join, basename } from "node:path";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { def } from "./registry.ts";
import { one, run } from "../../core/db.ts";
import { viewSchema, checkView } from "../asks/ui-blocks.ts";
import { kindsOf } from "./shapes.ts";
import { newId, now, HttpError } from "../../core/util.ts";
import type { ToolContext } from "./context.ts";
import { runArtifactFile, artifactRoots } from "./files.ts";
import { addRunEvent } from "../agent/run/runs.ts";

/** Kept in step with ui-pages.ts PAGE_MAX (imported lazily there). */
const PAGE_MAX_CHARS = 300_000;

export const askOption = z.union([
  z.string(),
  z.object({
    label: z.string().describe("按钮上的字，几个字"),
    message: z.string().optional().describe("点了以后替本人说的话（写成本人的口吻，具体到能直接照做）；不填就用 label"),
  }),
]);

export const toOptions = (list: z.infer<typeof askOption>[] | undefined) => (list ?? []).map((o) => (typeof o === "string" ? { label: o } : o));

/** Long enough to catch a quick answer, short enough for every client's tool-call timeout. */
export const ASK_WAIT_MAX = 50;

export function registerDisplayTools() {
  def({
    name: "suggest_next",
    description:
      "给这次回答附上本人可以一键推进的下一步（按钮）：你的回答以一个建议、待本人拍板的选择或可以接着做的事结尾时用，本人点一下就等于说了那句话，不用再复述。1–3 个，推荐的放第一个；message 写成本人的口吻、具体到你能直接照做（“按方案 A 改，改完跑测试”）。在写回答正文之前调用（按钮总显示在回答下面，和调用先后无关），调用之后把回答正文完整写出来，作为这一轮最后的输出；思考里打的草稿本人看不到，不算写过。正文不再列这些选项。没有值得推进的下一步就不用。",
    schema: z.object({ options: z.array(askOption).min(1).max(3), question: z.string().optional().describe("一句话说明要本人选什么（可省）") }),
    handler: async (ctx, a) => {
      if (ctx.shadow) return "（对比运行）不附建议按钮。";
      const inGroup = await extensions("groupSteps")[0]?.(ctx.app, ctx.runId, ctx.userId, toOptions(a.options), a.question ?? "");
      if (inGroup) return inGroup;
      const { createAsk, conversationOfRun } = await import("../asks/asks.ts");
      if (!await conversationOfRun(ctx.app, ctx.runId)) return "这次运行不在对话里，没有地方放按钮；把建议写在回答里即可。";
      if (await one(ctx.app.db, "select 1 from asks where run_id = ? and status = 'pending' and json_extract(context, '$.handler') = 'rule-enable'", ctx.runId))
        return "本轮规则已有宿主的启用确认卡片，不再附建议按钮。其他后续建议写在回答正文里即可。";
      const ask = await createAsk(ctx.app, { runId: ctx.runId, userId: ctx.userId, kind: "suggestion", question: a.question ?? "", options: toOptions(a.options) });
      return `已附上 ${ask.options.length} 个下一步按钮，会显示在这次回答下面。现在写回答正文：用和本人对话的语言把结论完整写出来，作为这一轮最后的输出，不用再列这些选项；思考里的草稿本人看不到，不能写“详见上文”。调用前已经在回答里写完正文的，这一轮到此结束。`;
    },
  });

  def({
    name: "show",
    description:
      "把组件块放在这一轮回答的下面给本人看（只展示，不用回答）：结论色块（callout）、指标（metric，带变化和走势）、表格（可排序）、柱状 / 横向条形 / 折线 / 面积 / 饼图、方案对比、时间线、Markdown。数据、对比、进度用文字说不清时用；数据要来自工具查到的记录，不要估计。报告先放 callout 写结论，再放 metric 和图表，明细在后。网页、插件页和飞书卡片里直接画出来，别的渠道收到文字版和网页链接。交出后回答正文里不要再把内容写一遍，一两句说明看什么即可。图片（image）：网上的图给 url；本机生成的图（截图、画出来的图）给 path，宿主存下来，网页和飞书卡片里都能看，不要自己起 HTTP 服务（127.0.0.1、localhost 的地址别人打不开）。要本人选择或填写时用 ask_user 的 fields / view。",
    schema: z.object({
      title: z.string().max(80).optional().describe("这组内容的标题"),
      components: viewSchema.describe("要展示的组件，按顺序"),
    }),
    brief: { components: `要展示的组件，按顺序，每项写 type 和它的字段（? 可不写）。没用过的先看 omem_help("show")，里面有每个字段的说明。\n${kindsOf(viewSchema)}` },
    handler: async (ctx, a) => {
      if (ctx.shadow) return "（对比运行）不展示。";
      checkView(a.components);
      await fillPages(ctx, a.components);
      await fillImages(ctx, a.components);
      const { conversationOfRun, nudgePlugin } = await import("../asks/asks.ts");
      const conversationId = await conversationOfRun(ctx.app, ctx.runId);
      if (!conversationId) return "这次运行不在对话里，没有地方展示；把内容写在回答里即可。";
      const id = newId("uv");
      await run(ctx.app.db, "insert into ui_views(id,run_id,conversation_id,user_id,title,components,created_at) values(?,?,?,?,?,?,?)", id, ctx.runId, conversationId, ctx.userId, a.title ?? "", JSON.stringify(a.components), now());
      await ctx.app.emit({ type: "ui", id, conversationId });
      await nudgePlugin(ctx.app, conversationId);
      return `已放在这一轮回答的下面（${id}）。回答里不要再把内容写一遍。`;
    },
  });

  def({
    name: "ui_page",
    description:
      "写一个交互页（单个 HTML 文件）：可以点的界面原型、几种交互方式的对比、参数可调的小计算或模拟、定制的可视化。宿主在沙箱里显示它：不能联网（脚本、样式、图片都要写在文件里，图片用 data:），读不到 omem 的数据，也调不了接口；页面的颜色用 CSS 变量 --bg --panel --ink --ink-2 --muted --line --accent，跟着本人的浅色 / 深色主题。页面里可用 window.omem：omem.submit(value, summary) 把本人的选择交回（只在这个页面放进 ask_user 的 view 时有效，返回 Promise），omem.draft(value) 存草稿，omem.onInit(fn) 拿到草稿和能否提交，omem.onTheme(fn)。要在 390 像素宽也能用。写好后不会自动显示：用 show 或 ask_user 的 view 放 {type:\"page\", id}。改页面时带上 page_id，会存成新的一版。表格、图表、方案对比这类用组件块就够的，不要做页面。",
    write: true,
    schema: z.object({
      title: z.string().min(1).max(80),
      html: z.string().max(PAGE_MAX_CHARS).optional().describe("整个页面的 HTML（含内联的 <style>、<script>）"),
      path: z.string().min(1).max(1000).optional().describe("或者：工作区里的一个 .html 文件（编码交办的工作区或 $OMEM_ARTIFACTS 下）"),
      page_id: z.string().max(40).optional().describe("改已有的页面时给出，存成新的一版"),
    }),
    handler: async (ctx, a) => {
      if (ctx.shadow) return "（对比运行）不写页面。";
      if (!!a.html === !!a.path) throw new HttpError(400, "html 和 path 给一个");
      let html = a.html ?? "";
      if (a.path) {
        if (!ctx.runId) throw new HttpError(400, "path 只在运行里可用");
        const { realpathSync, statSync } = await import("node:fs");
        const { resolve: resolvePath, sep } = await import("node:path");
        const real = (p: string) => { try { return realpathSync(p); } catch { return null; } };
        const roots = (await artifactRoots(ctx)).map(real).filter((r): r is string => !!r);
        const found = (isAbsolute(a.path) ? [a.path] : roots.map((r) => resolvePath(r, a.path!))).map(real).find((p): p is string => !!p && roots.some((r) => p.startsWith(r + sep)));
        if (!found || !/\.html?$/i.test(found) || !statSync(found).isFile()) throw new HttpError(400, `找不到 ${a.path}：写工作区里的一个 .html 文件（相对路径），或 $OMEM_ARTIFACTS 下的文件`);
        if (statSync(found).size > PAGE_MAX_CHARS * 3) throw new HttpError(400, "文件太大");
        html = readFileSync(found, "utf8");
      }
      const { conversationOfRun } = await import("../asks/asks.ts");
      const { savePage } = await import("../asks/ui-pages.ts");
      const saved = await savePage(ctx.app, { pageId: a.page_id, title: a.title, html, runId: ctx.runId, conversationId: await conversationOfRun(ctx.app, ctx.runId), userId: ctx.userId });
      return `已存交互页 ${saved.id}（第 ${saved.version} 版）。用 show({components:[{type:"page", id:"${saved.id}"}]}) 给本人看，或放进 ask_user 的 view 让本人在页面里选（页面里调用 omem.submit）。页面在沙箱里，不能联网。`;
    },
  });
}

/** Pages a view points to must be this person's; their titles ride along for text and cards. */
export async function fillPages(ctx: ToolContext, view: import("../asks/ui-blocks.ts").ViewComponent[]) {
  const { getPage } = await import("../asks/ui-pages.ts");
  for (const c of view) if (c.type === "page") c.title = (await getPage(ctx.app, c.id, ctx.userId, c.version)).title;
}

const VIEW_IMAGE_MAX = 10 * 1024 * 1024;

/** What a picture file is by its first bytes (never by its name): the kinds both the web and Feishu show. */
function imageKind(head: Buffer): string | null {
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpg";
  if (head.subarray(0, 4).toString("latin1") === "GIF8") return "gif";
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return null;
}

/**
 * The file an image block's `path` names, as this run sees it: the work's folders and $OMEM_ARTIFACTS
 * (artifactRoots), the folders it may write, and its private /tmp (a sandboxed command's /tmp is a folder
 * of this run on the host, agents/sandbox-tmp.ts). Links are resolved first; nothing outside those.
 */
async function runImageFile(ctx: ToolContext, path: string): Promise<string> {
  const artifact = await runArtifactFile(ctx, path);
  if (artifact) return artifact;
  const { realpathSync, statSync } = await import("node:fs");
  const { posix, relative, resolve: resolvePath, sep } = await import("node:path");
  const real = (p: string) => { try { return realpathSync(p); } catch { return null; } };
  const box = ctx.commandSandbox;
  const tmp = box?.workspace?.privateTmp ?? box?.own?.plan.privateTmp;
  const roots = [...(ctx.runId ? await artifactRoots(ctx) : []), ...(box?.workspace?.rw ?? []), ...(tmp ? [tmp] : [])];
  const bases = roots.map(real).filter((r): r is string => !!r);
  const inTmp = isAbsolute(path) && (posix.normalize(path) === "/tmp" || posix.normalize(path).startsWith("/tmp/"));
  const candidates = inTmp ? (tmp ? [join(tmp, relative("/tmp", posix.normalize(path)))] : []) : isAbsolute(path) ? [path] : roots.map((r) => resolvePath(r, path));
  const found = candidates.map(real).find((p): p is string => !!p && bases.some((b) => p.startsWith(b + sep)));
  if (!found || !statSync(found).isFile())
    throw new HttpError(400, `找不到图片 ${path}：给工作区里的相对路径，或 $OMEM_ARTIFACTS、/tmp 下的文件${inTmp && !tmp ? "（这一轮没有沙箱里的 /tmp：把图放进 $OMEM_ARTIFACTS）" : ""}`);
  if (statSync(found).size > VIEW_IMAGE_MAX) throw new HttpError(400, `${path} 超过 10MB：压缩或缩小后再给`);
  return found;
}

/**
 * Images a view shows from a file on this machine (`path`): kept with the stored files like
 * generate_image's (files/<hash>.<ext>), recorded on the run so whoever may read the run may open it,
 * and shown by omem's own address (/api/files/…); a Feishu card uploads the file itself (lark-ui.ts).
 */
export async function fillImages(ctx: ToolContext, view: import("../asks/ui-blocks.ts").ViewComponent[]) {
  for (const c of view) {
    if (c.type !== "image" || !c.path) continue;
    if (!ctx.runId) throw new HttpError(400, "图片的 path 只在运行里可用");
    const file = await runImageFile(ctx, c.path);
    const buf = readFileSync(file);
    const kind = imageKind(buf.subarray(0, 12));
    if (!kind) throw new HttpError(400, `${c.path} 不是 png / jpg / gif / webp 图片`);
    const { saveAttachment } = await import("../agent/run/attachments.ts");
    const saved = await saveAttachment(ctx.app, buf, `${basename(file).replace(/\.[^.]*$/, "")}.${kind}`, `image/${kind === "jpg" ? "jpeg" : kind}`, ctx.userId);
    const url = `/api/files/${saved.name}`;
    await addRunEvent(ctx.app, ctx.runId, "image", { name: saved.name, url, via: "show", ...(c.caption ? { caption: c.caption } : {}) });
    c.url = url;
    delete c.path;
  }
}
