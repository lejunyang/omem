import { HttpError } from "../../core/util.ts";
import type { Drawn } from "./figure.ts";

/** Pixels per laid-out pixel: a full-width picture of a document is 2880 across, sharp on a phone and when zoomed. */
export const SCALE = 3;

type Sharp = typeof import("sharp");
let loading: Promise<Sharp> | null = null;
function sharp(): Promise<Sharp> {
  loading ??= import("sharp").then((m) => (m as unknown as { default: Sharp }).default);
  return loading.catch((e: Error) => { loading = null; throw new HttpError(503, `这台机器装不上画图用的 sharp：${e.message.split("\n")[0]}`); });
}

const pixels = async (svg: string, density = 72) => (await sharp())(Buffer.from(svg), { density });

let chinese: Promise<boolean> | null = null;
/**
 * Whether this machine has a Chinese typeface. Without one the text comes out as boxes: 一 is a flat
 * stroke in any real typeface and as tall as it is wide in a box.
 */
function hasChinese(): Promise<boolean> {
  chinese ??= (async () => {
    const image = await pixels(`<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><rect width="60" height="60" fill="#fff"/><text x="10" y="42" font-size="40" font-family="'Noto Sans SC','Noto Sans CJK SC',sans-serif">一</text></svg>`);
    const { data, info } = await image.greyscale().raw().toBuffer({ resolveWithObject: true });
    const inked = Array.from({ length: info.height }, (_, y) => y).filter((y) => data.subarray(y * info.width * info.channels, (y + 1) * info.width * info.channels).some((v) => v < 128));
    return inked.length > 0 && inked.at(-1)! - inked[0] < 16;
  })();
  chinese.catch(() => { chinese = null; });
  return chinese;
}

/** The drawing as a PNG. */
export async function toPng(drawn: Drawn): Promise<Buffer> {
  if (!(await hasChinese())) throw new HttpError(503, "这台机器没有中文字体，图上的中文会变成方框：装上再画（Debian、Ubuntu 是 apt install fonts-noto-cjk）");
  return (await pixels(drawn.svg, 72 * SCALE)).png({ compressionLevel: 9 }).toBuffer();
}
