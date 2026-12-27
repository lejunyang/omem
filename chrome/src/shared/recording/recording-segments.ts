import { MAX_IMAGE_BYTES } from "../../../../src/adapters/remote/recording/import-limits.ts";
import { recordingSubmissions } from "../../../../src/adapters/remote/recording/recording-submissions.ts";
import {
  BODY_BUDGET, MAX_UPLOAD_IMAGES, MAX_UPLOAD_REQUESTS, MAX_UPLOAD_STEPS, planUpload, stepOrder, uploadRequest, uploadStep,
  type ImportRequest, type RecordedRequest, type RecordedStep, type RecordingSession
} from "./recording";

// src/app/http/server.ts 限制的是整个 JSON 的 UTF-8 字节数，不能按 JS 字符数估计。
export const MAX_SEGMENT_BYTES = 50 * 1024 * 1024;
export const RECORDING_REMINDER = MAX_UPLOAD_STEPS * 0.9;
const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const bodyCount = (r: { requestBody?: string; responseBody?: string }) => Number(!!r.requestBody) + Number(!!r.responseBody);
const base64Length = (size: number) => 4 * Math.ceil(size / 3);

/** 录到九成时就提醒。满一份仍可照常上传，下一步才需要分段。 */
export function recordingLimitHint(count: number): string {
  if (count < RECORDING_REMINDER) return "";
  if (count > MAX_UPLOAD_STEPS) return `已超过 ${MAX_UPLOAD_STEPS} 步，停止后可分段保存。`;
  if (count === MAX_UPLOAD_STEPS) return `已满 ${MAX_UPLOAD_STEPS} 步。现在可存一份，继续录可分段保存。`;
  return `单份还能记 ${MAX_UPLOAD_STEPS - count} 步，超过 ${MAX_UPLOAD_STEPS} 步可分段保存。`;
}

/** 与回放共用表单判定。分界碰到点击或回车引起的 submit，把整组放到下一段，不复制动作。 */
function submissionBoundaries(steps: RecordedStep[]) {
  const linked = recordingSubmissions(steps.map((step, i) => ({
    id: i + 1, page_id: String(step.tabId), at_ms: Math.round(step.at), kind: step.kind, action: step.action
  })));
  // 相互穿插的多个标签页可能有重叠的提交区间。
  const blocked = new Int32Array(steps.length + 1);
  for (const { sourceStep, submitStep } of linked) {
    blocked[sourceStep]++;
    blocked[submitStep]--;
  }
  for (let i = 1; i < blocked.length; i++) blocked[i] += blocked[i - 1];
  return blocked;
}

/** 请求跟着同一标签页中最后一次操作，和宿主 import.ts 对齐。没有前序操作的请求归入当时那段的起始页。 */
function requestsByStep(ordered: RecordedStep[], requests: RecordedRequest[]) {
  const network = ordered.map(() => [] as RecordedRequest[]);
  const byTab = new Map<number, number>();
  let next = 0;
  for (const request of [...requests].sort((a, b) => a.at - b.at)) {
    while (next < ordered.length && Math.round(ordered[next].at) <= Math.round(request.at)) {
      byTab.set(ordered[next].tabId, next);
      next++;
    }
    network[byTab.get(request.tabId) ?? Math.max(0, next - 1)].push(request);
  }
  return network;
}

interface SegmentOptions {
  imageSizes?: Map<string, number>;
  demoId?: string;
  maxBytes?: number;
}

export interface SegmentPlan {
  index: number;
  first: number;
  last: number;
  name: string;
  warning: string;
  body: Omit<ImportRequest, "images">;
  imageKeys: string[];
}

/** 先按完整数据切小。只有单步本身已超限才沿用原上传取舍，并在确认前列出省略数量。 */
export function planSegments(session: RecordingSession, steps: RecordedStep[], requests: RecordedRequest[], options: SegmentOptions = {}): SegmentPlan[] {
  if (steps.length <= MAX_UPLOAD_STEPS) return [];
  const ordered = [...steps].sort(stepOrder);
  const network = requestsByStep(ordered, requests);
  const requestOrder = new Map(requests.map((request, i) => [request, i]));
  const blocked = submissionBoundaries(ordered);
  const maxBytes = options.maxBytes ?? MAX_SEGMENT_BYTES;
  const pages = new Map<number, { url: string; title: string }>();
  const costs = ordered.map((step, i) => {
    const before = pages.get(step.tabId);
    const url = step.action.url || before?.url || session.startUrl;
    const title = step.action.title || (before?.url === url ? before.title : "");
    pages.set(step.tabId, { url, title });
    const size = step.screenshot && options.imageSizes ? options.imageSizes.get(step.screenshot) : 0;
    const omitted = !!step.screenshot && (size === undefined || size > MAX_IMAGE_BYTES);
    const wire = omitted ? { ...step, screenshot: undefined } : step;
    // 每项多算一个数组分隔逗号，整段最多多算三个字节。图片只读长度，不把几十张图同时转成字符串。
    let cost = bytes(uploadStep(wire)) + 1;
    if (wire.screenshot) cost += bytes({ key: wire.screenshot, data: "" }) + base64Length(size ?? 0) + 1;
    let chars = 0;
    for (const r of network[i]) {
      cost += bytes(uploadRequest(r)) + 1;
      chars += (r.requestBody?.length ?? 0) + (r.responseBody?.length ?? 0);
    }
    return { url, title, wire, omitted, cost, chars };
  });

  const plans: SegmentPlan[] = [];
  for (let offset = 0; offset < ordered.length;) {
    const index = plans.length + 1;
    const first = offset + 1;
    // 名字不含总段数。续录多出一段时，先前存好的段不改名。
    const name = `第 ${index} 段 · ${session.goal.trim() || "浏览器录制"}`;
    const goal = name.length > 2000 ? name.slice(0, 1999).replace(/[\uD800-\uDBFF]$/, "") + "…" : name;
    const source = { ...session, goal, ...(offset ? { startUrl: costs[offset].url, startTitle: costs[offset].title, startedAt: ordered[offset].at } : {}) };
    const fields = { organize: false, segment: { index, first, key: "0".repeat(64) }, ...(options.demoId ? { demoId: options.demoId } : {}) };
    let size = bytes({ ...planUpload(source, [], []).body, ...fields, images: [] });
    let count = 0, chars = 0, images = 0, last = offset;
    while (last < ordered.length && last - offset < MAX_UPLOAD_STEPS) {
      const step = costs[last];
      size += step.cost;
      count += network[last].length;
      chars += step.chars;
      if (step.wire.screenshot) images++;
      if (size > maxBytes || count > MAX_UPLOAD_REQUESTS || chars > BODY_BUDGET || images > MAX_UPLOAD_IMAGES) break;
      last++;
    }
    const upper = Math.max(last, first);
    while (last > offset && blocked[last]) last--;
    // 单步过大，或整组提交放不进一段时，先守住单份上限和每个步骤。
    if (last === offset) last = upper;
    const slice = costs.slice(offset, last);
    // 同一毫秒的请求跨标签页时，仍按原记录顺序编号。
    const localRequests = network.slice(offset, last).flat().sort((a, b) => a.at - b.at || requestOrder.get(a)! - requestOrder.get(b)!);
    const plan = planUpload(source, slice.map(c => c.wire), localRequests);
    const body = { ...plan.body, ...fields };
    const notes: string[] = [];
    const missing = slice.filter(c => c.omitted).length;
    if (missing) notes.push(`${missing} 张截图超过 3 MB 或已缺失`);
    if (last === first) {
      const img = plan.imageKeys[0];
      const imgCost = img ? bytes({ key: img, data: "" }) + base64Length(options.imageSizes?.get(img) ?? 0) : 0;
      let extra = bytes({ ...body, images: [] }) + imgCost - maxBytes;
      // 同一步的请求不能拆到别段。先减正文，再减最早的请求，仍保留动作和能带上的图。
      for (let j = body.network.length - 1; j >= 0 && extra > 0; j--) {
        const r = body.network[j];
        if (!bodyCount(r)) continue;
        const { requestBody, responseBody, ...short } = r;
        if (requestBody) short.requestBodyTruncated = true;
        if (responseBody) short.responseBodyTruncated = true;
        extra -= bytes(r) - bytes(short);
        body.network[j] = short;
      }
      let dropped = 0;
      while (extra > 0 && dropped < body.network.length) extra -= bytes(body.network[dropped++]) + (dropped < body.network.length ? 1 : 0);
      if (extra > 0) throw new Error(`第 ${first} 步超过上传上限。`);
      body.network.splice(0, dropped);
      const bodies = (list: typeof localRequests | typeof body.network) => list.reduce((n, r) => n + bodyCount(r), 0);
      const removed = bodies(localRequests) - bodies(body.network);
      if (removed) notes.push(`${removed} 份请求或响应正文超限`);
      if (body.network.length < localRequests.length) notes.push(`${localRequests.length - body.network.length} 个请求超限`);
    }
    plans.push({ index, first, last, name: goal, body, imageKeys: plan.imageKeys, warning: notes.length ? "不上传：" + notes.join("、") : "" });
    offset = last;
  }
  return plans;
}

/** 截图键是本次录制里唯一的步骤 id。连接、账号、演示、段号和段内材料变了都不能沿用旧回执。 */
export async function segmentKey(sessionId: string, destination: string, part: SegmentPlan) {
  const text = JSON.stringify([sessionId, destination, part.body]);
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
}
