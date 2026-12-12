import { def } from "./registry.ts";
import { z } from "zod";
import { addRunEvent } from "../agent/run/runs.ts";
import { HttpError } from "../../core/util.ts";
import { createHash } from "node:crypto";
import { OWNER } from "../../core/users.ts";

export function registerImageTools() {
  def({
    name: "generate_image",
    description:
      "用图片生成模型画一张图（设置 → 后端与模型 → 图片生成配好后才有这个工具）。prompt 写清画面内容、风格、要出现的文字；示意图和流程图写明各部分和关系。" +
      "返回图片的本机路径和网页地址：在飞书里发用 lark_send_file(path)，写进 Wiki 页面用 Markdown 图片 ![说明](地址)。每张都要花钱，先想清楚再画，一次一张。",
    write: true,
    schema: z.object({
      prompt: z.string().trim().min(1).max(8000).describe("画什么：内容、风格、构图、要出现的文字"),
      size: z.string().regex(/^(auto|\d{3,4}x\d{3,4})$/).optional().describe("auto、1024x1024、1536x1024（横）、1024x1536（竖）；不写用设置里的"),
      quality: z.enum(["auto", "low", "medium", "high"]).optional(),
      background: z.enum(["auto", "transparent", "opaque"]).optional().describe("transparent 透明背景（图标、贴图）"),
    }),
    handler: async (ctx, a) => {
      const { generateImage } = await import("../base/media/images.ts");
      const img = await generateImage(ctx.app, { prompt: a.prompt, size: a.size, quality: a.quality, background: a.background });
      if (ctx.runId) addRunEvent(ctx.app, ctx.runId, "image", { name: img.name, url: img.url, model: img.model, prompt: a.prompt.slice(0, 400) });
      return [
        `已生成（${img.model}，${Math.round(img.bytes / 1024)} KB）。`,
        `本机路径：${img.path}`,
        `网页地址：${img.url}（Markdown：![](${img.url})）`,
        img.revisedPrompt ? `模型实际使用的描述：${img.revisedPrompt}` : "",
      ].filter(Boolean).join("\n");
    },
  });

  def({
    name: "make_qr",
    description:
      "把一段文字（多数是链接）做成二维码图，让人用手机扫：测试环境的页面、要在手机上打开的地址。图存成这次运行的产物，返回地址：" +
      "发到飞书用 lark_send_file(path=地址)，网页回答里写 Markdown ![说明](地址)，show 的 image 块写 path=地址。只在运行里可用。",
    write: true,
    schema: z.object({
      text: z.string().min(1).max(2000).describe("要放进二维码的文字，原样编码（链接写完整，带 https://）"),
      caption: z.string().trim().max(200).optional().describe("图下的一句说明，比如“退款详情页（测试环境）”"),
      level: z.enum(["L", "M", "Q", "H"]).optional().describe("纠错等级，默认 M；要印出来贴在会磨损的地方用 Q 或 H，内容很长时用 L 让码疏一点"),
    }),
    handler: async (ctx, a) => {
      if (!ctx.runId) throw new HttpError(400, "make_qr 只在运行里可用：二维码图存成这次运行的产物");
      const { encodeQr, qrPng } = await import("../base/media/qr.ts");
      let qr: import("../base/media/qr.ts").QrCode;
      try {
        qr = encodeQr(a.text, { level: a.level });
      } catch (e) {
        throw new HttpError(400, `${(e as Error).message}。缩短内容（比如去掉链接里用不到的参数），或换纠错等级 L 再试`);
      }
      // At least ~340 px across, 8 px a module otherwise.
      const png = qrPng(qr.modules, { scale: Math.max(8, Math.ceil(340 / (qr.size + 8))) });
      const bytes = Buffer.byteLength(a.text, "utf8");
      const { createHash } = await import("node:crypto");
      const { attachBytes } = await import("../agent/run/artifacts.ts");
      const art = await attachBytes(ctx.app, ctx.runId, png, `qr-${createHash("sha256").update(a.text).digest("hex").slice(0, 10)}.png`, {
        source: "agent", by: ctx.userId ?? OWNER, caption: a.caption || `二维码：${a.text.length > 80 ? `${a.text.slice(0, 80)}…` : a.text}`,
      });
      return [
        `二维码已存成产物 ${art.id}（版本 ${qr.version}，${qr.size}×${qr.size} 模块，纠错 ${qr.level}，${bytes} 字节）。`,
        `地址：${art.url}`,
        `发到飞书：lark_send_file(path="${art.url}")；网页回答里写 ![${a.caption || "二维码"}](${art.url})；show 的 image 块用 path="${art.url}"。`,
        bytes > 1000 ? "内容较长，二维码很密，手机可能要放大才扫得上：能缩短就先缩短（去掉用不到的参数）。" : "",
      ].filter(Boolean).join("\n");
    },
  });
}
