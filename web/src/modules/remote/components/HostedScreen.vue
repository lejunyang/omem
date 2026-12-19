<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { get, post } from "../../../api";
import { toast } from "../../../store";
import Skeleton from "../../../ui/Skeleton.vue";

const props = defineProps<{ id: string; width: number; height: number; manual: boolean }>();
const src = ref(""), failed = ref(false), busy = ref(false);
const url = `/api/emulator/phones/${props.id}`;
let done = false, timer = 0, errors = 0;
async function refresh() {
  if (!document.hidden) {
    try {
      const { jpeg } = await get<{ jpeg: string }>(url + "/frame");
      src.value = "data:image/jpeg;base64," + jpeg;
      errors = 0;
      failed.value = false;
    } catch {
      if (++errors > 4) failed.value = true;
    }
  }
  if (!done) timer = window.setTimeout(refresh, document.hidden || errors ? 1200 : 240);
}
onMounted(refresh);
onBeforeUnmount(() => { done = true; clearTimeout(timer); });

async function act(action: object) {
  if (!props.manual || busy.value) return;
  busy.value = true;
  try { await post(url + "/act", action); }
  catch (e) { toast((e as Error).message, "error"); }
  finally { busy.value = false; }
}
let start: { x: number; y: number; time: number } | null = null;
function point(e: PointerEvent) {
  const box = (e.currentTarget as HTMLImageElement).getBoundingClientRect();
  return {
    x: Math.min(props.width - 1, Math.max(0, Math.floor((e.clientX - box.left) * props.width / box.width))),
    y: Math.min(props.height - 1, Math.max(0, Math.floor((e.clientY - box.top) * props.height / box.height))),
  };
}
function down(e: PointerEvent) {
  if (!props.manual || busy.value || !e.isPrimary || e.button !== 0) return;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  start = { ...point(e), time: e.timeStamp };
}
function up(e: PointerEvent) {
  if (!start || !e.isPrimary) return;
  const { x, y, time } = start;
  start = null;
  const to = point(e), duration = Math.round(Math.min(3000, Math.max(100, e.timeStamp - time)));
  void act(Math.hypot(to.x - x, to.y - y) < 15 && duration < 500 ? { kind: "tap", x, y }
    : { kind: "swipe", x, y, toX: to.x, toY: to.y, duration });
}
</script>

<template>
  <div class="host">
    <div class="display">
      <img v-if="src" :src="src" :class="{ manual }" draggable="false" alt="Android 屏幕" @pointerdown="down" @pointerup="up" @pointercancel="start = null" />
      <div v-else class="wait"><Skeleton :rows="6" /></div>
      <span v-if="failed" class="warning small" role="status">画面更新中，稍后自动重试</span>
    </div>
    <div v-if="manual" class="keys">
      <button v-for="(label, key) in { back: '返回', home: '主页', recent: '最近应用' }" :key="key" class="btn sm" :disabled="busy" @click="act({ kind: 'key', key })">{{ label }}</button>
    </div>
  </div>
</template>

<style scoped>
.host { display: flex; flex-direction: column; height: 100%; gap: 12px; padding: 16px; }
.display { min-height: 0; flex: 1; display: flex; justify-content: center; align-items: center; position: relative; }
img { width: auto; height: auto; max-height: 100%; max-width: 100%; border-radius: 16px; box-shadow: 0 0 0 4px var(--ink); }
.manual { cursor: pointer; touch-action: none; user-select: none; }
.wait { width: min(100%, 300px); }
.warning { position: absolute; bottom: 16px; padding: 6px 10px; background: var(--panel); border-radius: 6px; }
.keys { display: flex; justify-content: center; gap: 8px; }
</style>
