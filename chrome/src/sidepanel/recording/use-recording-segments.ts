import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from "vue";
import { MAX_UPLOAD_STEPS } from "../../shared/recording/recording";
import { planSegments, segmentKey, type SegmentPlan } from "../../shared/recording/recording-segments";
import { listRequests, recordingImageSizes, rememberSegment, segmentReceipt } from "../../shared/recording/recording-store";
import { confirmDialog } from "../../shared/ui/dialog";
import type { DemoContext } from "../use-demo";
import type { OmemContext } from "../use-omem";
import type { RecordingContext } from "./use-recording";

type Part = SegmentPlan & { key: string; saved: string | null };
type Preview = { snapshot: ReturnType<RecordingContext["uploadSnapshot"]>; parts: Part[] };

/** 停止后只准备本地预览和回执，点击保存才上传。关掉侧栏后不在后台继续发送。 */
export function useRecordingSegments(rec: RecordingContext, goal: Ref<string>, omem: OmemContext, demo: DemoContext) {
  const split = computed(() => rec.session.value?.status === "stopped" && rec.items.value.length > MAX_UPLOAD_STEPS);
  const preview = shallowRef<Preview | null>(null);
  const rows = computed(() => preview.value?.parts ?? []);
  const savedCount = computed(() => rows.value.filter(part => part.saved).length);
  const complete = computed(() => rows.value.length > 0 && savedCount.value === rows.value.length);
  const sending = ref(0);
  const error = ref("");
  const ready = computed(() => !!preview.value && !complete.value && !sending.value);
  let version = 0;

  // 编辑说明、删除步骤或续录会改变分段。只认当前目标和这份内容的回执，不挪用旧版本的进度。
  watch([rec.items, split, goal, omem.recordingDestination, () => demo.current.value?.id], async ([, active, name, destination, demoId]) => {
    const seq = ++version;
    preview.value = null;
    error.value = "";
    const session = rec.session.value;
    if (!active || !session || !destination) return;
    try {
      const snapshot = rec.uploadSnapshot(name);
      const [requests, imageSizes] = await Promise.all([listRequests(), recordingImageSizes()]);
      if (version !== seq) return;
      const parts: Part[] = [];
      for (const part of planSegments({ ...session, goal: name }, snapshot.steps, requests, { demoId, imageSizes })) {
        if (version !== seq) return;
        const key = await segmentKey(session.id, destination.key, part);
        parts.push({ ...part, key, saved: await segmentReceipt(key) });
      }
      if (version === seq) preview.value = { snapshot, parts };
    } catch (e) {
      if (version === seq) error.value = `无法准备分段。${(e as Error).message}`;
    }
  }, { immediate: true });
  onBeforeUnmount(() => { version++; });

  /** 逐段保存，失败即停。已交出的请求可能迟到，所以宿主也按本段内容去重。 */
  async function saveSegments() {
    const current = rec.session.value;
    const batch = preview.value;
    if (!ready.value || !batch || current?.status !== "stopped") return;
    const seq = version;
    const demoId = demo.current.value?.id;
    const valid = () => seq === version && demoId === demo.current.value?.id;
    const pending = batch.parts.filter(part => !part.saved);
    const warnings = pending.filter(part => part.warning).map(part => `第 ${part.first}–${part.last} 步，${part.warning}`);
    if (warnings.length && !await confirmDialog("部分附件无法上传，仍要保存？", {
      message: warnings.join("\n") + "\n每一步都会保存，原录制仍在本机。", okText: "继续保存"
    })) return;
    if (!valid() || sending.value) return;
    error.value = "";
    try {
      for (const part of pending) {
        if (!valid()) return;
        sending.value = part.index;
        const body = { ...part.body, segment: { index: part.index, first: part.first, key: part.key } };
        const result = await batch.snapshot.submit(body, part.imageKeys, valid);
        const id = result.recording?.id;
        if (!id) throw new Error("没有收到录制编号。");
        await rememberSegment(current.id, part.key, id);
        if (!valid()) return;
        preview.value = { snapshot: batch.snapshot, parts: rows.value.map(row => row.key === part.key ? { ...row, saved: id } : row) };
      }
    } catch (e) {
      if (valid()) error.value = `第 ${sending.value} 段未确认保存。${(e as Error).message}`;
    } finally {
      sending.value = 0;
      if (demoId && valid()) void demo.refresh();
    }
  }

  return { split, rows, savedCount, complete, sending, ready, error, saveSegments };
}
