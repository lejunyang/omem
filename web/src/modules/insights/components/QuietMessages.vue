<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { get, put } from "../../../api";
import Skeleton from "../../../ui/Skeleton.vue";
import { fmtTime, relTime, toast } from "../../../store";

/** 某个入口最近 7 天判成“不用管”的消息；标上“这条该提醒我”就成了以后判断和复盘的反例，再点一次取消。 */
const props = defineProps<{ entry: string; label: string }>();
/** src/loops/intake/quiet-marks.ts `QuietMessage`. */
type QuietMessage = { id: string; at: string; chat: string; sender: string; text: string; why: string; runId: string | null; source: { id: string; line: number | null } | null; marked: boolean };
const STEP = 20;
const messages = ref<QuietMessage[]>([]), more = ref(0), shown = ref(STEP), loading = ref(true), error = ref(""), saving = ref<string[]>([]);

async function load() {
  loading.value = true;
  error.value = "";
  try {
    const r = await get<{ messages: QuietMessage[]; more: number }>(`/api/listen/quiet?entry=${props.entry}`);
    messages.value = r.messages;
    more.value = r.more;
    shown.value = STEP;
  } catch (e) { error.value = (e as Error).message; }
  finally { loading.value = false; }
}
async function mark(m: QuietMessage) {
  saving.value.push(m.id);
  try {
    m.marked = (await put<{ marked: boolean }>(`/api/listen/quiet/${encodeURIComponent(m.id)}`, { remind: !m.marked })).marked;
    if (m.marked) toast("记下了，以后像这样的会提醒你", "ok");
  } catch (e) { toast((e as Error).message, "error"); }
  finally { saving.value = saving.value.filter((id) => id !== m.id); }
}
onMounted(load);
watch(() => props.entry, load);
</script>

<template>
  <div class="quiet" :aria-label="`${label}判成不用管的消息`">
    <Skeleton v-if="loading" :rows="3" />
    <p v-else-if="error" role="alert" class="small">{{ error }} <button class="btn sm" @click="load">重试</button></p>
    <p v-else-if="!messages.length" class="small muted">近 7 天没有哪条是只被「{{ label }}」看过、又没提醒你的。</p>
    <template v-else>
      <article v-for="m in messages.slice(0, shown)" :key="m.id">
        <div class="small who">
          <strong>{{ m.sender || "有人" }}</strong><span class="muted">{{ m.chat ? `在 ${m.chat}` : "私聊" }}</span>
          <span class="muted" :title="fmtTime(m.at)">· {{ relTime(m.at) }}</span>
          <router-link v-if="m.runId" :to="`/runs/${m.runId}`" class="muted">看这次判断</router-link>
        </div>
        <p class="text">{{ m.text }}</p>
        <p v-if="m.why" class="small muted why">{{ m.why }}</p>
        <button type="button" class="btn sm" :class="{ on: m.marked }" :aria-pressed="m.marked" :disabled="saving.includes(m.id)" @click="mark(m)">{{ m.marked ? "已标“该提醒我”" : "这条该提醒我" }}</button>
      </article>
      <button v-if="messages.length > shown" type="button" class="lnk small" @click="shown += STEP">再看 {{ Math.min(STEP, messages.length - shown) }} 条</button>
      <p v-else-if="more" class="small muted">只列最近 {{ messages.length }} 条，还有 {{ more }} 条更早的。</p>
    </template>
  </div>
</template>

<style scoped>
.quiet { display: grid; gap: 4px; max-width: 760px; min-width: 0; }
article { border-bottom: 1px solid var(--line); padding: 10px 0; display: grid; gap: 4px; justify-items: start; min-width: 0; }
.who { display: flex; flex-wrap: wrap; gap: 4px 6px; }
.text, .why { margin: 0; max-width: 100%; overflow-wrap: anywhere; white-space: pre-wrap; }
.text { font-size: 13px; display: -webkit-box; -webkit-line-clamp: 4; line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; }
.btn.on { border-color: var(--accent); color: var(--accent); }
.quiet > .lnk { justify-self: start; }
</style>
