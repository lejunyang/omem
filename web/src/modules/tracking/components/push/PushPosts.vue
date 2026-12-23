<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { get, onServerEvent, onServerResync, type Ask } from "../../../../api";
import { fmtTime, relTime, toast } from "../../../../store";
import Icon from "../../../../ui/Icon.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import AskCard from "../../../asks/components/AskCard.vue";
import { afterText, doneText, KIND, type Posts } from "../../lib/push";

/** 要发到群里的：等着看的（和飞书上的是同一张卡，哪边答都行），发过的和没发的，还有没处找的人。 */
const props = defineProps<{ space: string }>();
const emit = defineEmits<{ settings: [] }>();
const data = ref<Posts | null>(null), asks = ref<Ask[]>([]), error = ref(""), opened = ref(new Set<string>());
let seq = 0, timer: ReturnType<typeof setTimeout> | undefined;
async function load() {
  const n = ++seq;
  try {
    const d = await get<Posts>(`/api/tracking/${encodeURIComponent(props.space)}/posts`);
    // 正在改字的那张不换掉。
    const list = await Promise.all(d.asks.map(async id => asks.value.find(a => a.id === id) ?? await get<Ask>(`/api/asks/${encodeURIComponent(id)}`)));
    if (n === seq) { data.value = d; asks.value = list; error.value = ""; }
  } catch (e) { if (n === seq) error.value = (e as Error).message; }
}
function soon() { clearTimeout(timer); timer = setTimeout(() => void load(), 500); }
onMounted(load);
const off = onServerEvent(e => { if (e.type === "ask" || e.type === "changed" && e.entity === "space") soon(); }), resync = onServerResync(() => void load());
onBeforeUnmount(() => { ++seq; clearTimeout(timer); off(); resync(); });
function answered(a: Ask) {
  asks.value = asks.value.filter(x => x.id !== a.id);
  if (a.result) toast(a.result, a.result.includes("没发") ? "error" : "ok");
  void load();
}
function toggle(id: string) { if (!opened.value.delete(id)) opened.value.add(id); }
</script>

<template>
  <div class="posts">
    <p v-if="error" class="err" role="alert">{{ error }} <button class="btn ghost sm" @click="load">重试</button></p>
    <Skeleton v-if="!data && !error" variant="cards" :rows="3" />
    <template v-if="data">
      <section aria-label="等着确认的">
        <h2 class="section-title">等着确认的</h2>
        <AskCard v-for="a in asks" :key="a.id" :ask="a" full @answered="answered" />
        <p v-if="!asks.length" class="muted none">{{ data.waiting ? `有 ${data.waiting} 条在等${data.waitsFor ?? "别人"}确认。` : "现在没有要确认的。" }}<button v-if="!data.waiting && !data.recent.length" type="button" class="btn ghost sm" @click="emit('settings')">去看打开了哪几种</button></p>
      </section>

      <section v-if="data.stuck.length" aria-label="没处找的人">
        <h2 class="section-title">没处找的人</h2>
        <p class="muted small lead">今天该找他们的，机器人没地方说：</p>
        <ul class="list">
          <li v-for="s in data.stuck" :key="s.item.id + s.who + s.why">
            <span class="main"><router-link v-if="s.item.canOpen" :to="`/items/${encodeURIComponent(s.item.id)}`">{{ s.item.title }}</router-link><template v-else>{{ s.item.title }}</template></span>
            <span class="small muted">找{{ s.who }} · {{ s.why }}</span>
          </li>
        </ul>
      </section>

      <section aria-label="最近发过的">
        <h2 class="section-title">最近发过的</h2>
        <p v-if="!data.recent.length" class="muted none">还没有发过。</p>
        <ul v-else class="list">
          <li v-for="p in data.recent" :key="p.id">
            <button type="button" class="row" :aria-expanded="opened.has(p.id)" :disabled="p.text === null" @click="toggle(p.id)">
              <Icon name="right" :size="13" class="chev" :class="{ open: opened.has(p.id), hide: p.text === null }" />
              <span class="main"><strong>{{ KIND[p.kind] }}</strong> · {{ p.chat ?? "一个你看不到名字的群" }}<template v-if="p.who"> · @ {{ p.who }}</template></span>
              <span class="small muted" :title="fmtTime(p.at)">{{ relTime(p.at) }}</span>
            </button>
            <span class="small said" :class="p.state">{{ doneText(p) }}<span v-if="p.state === 'sent'" class="after" :class="{ bad: p.disliked || p.recalled || p.stuck, good: p.reply }"> · {{ afterText(p) }}</span></span>
            <p v-if="opened.has(p.id)" class="text">{{ p.text }}</p>
          </li>
        </ul>
      </section>
    </template>
  </div>
</template>

<style scoped>
.posts { display: grid; grid-template-columns: minmax(0, 1fr); gap: 26px; max-width: 760px; }
section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; }
.section-title, .none, .lead, .err { margin: 0; }
.err { color: var(--danger); }
.none { font-size: 13.5px; }
.list { margin: 0; padding: 0; list-style: none; }
.list li { display: grid; gap: 2px; padding: 8px 0; min-width: 0; overflow-wrap: anywhere; font-size: 13.5px; }
.list li + li { border-top: 1px solid var(--line); }
.row { display: flex; align-items: baseline; gap: 6px; min-width: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.row:disabled { cursor: default; }
.main { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.main strong { font-weight: 550; }
.chev { flex: none; align-self: center; color: var(--muted); transition: transform 0.15s ease; }
.chev.open { transform: rotate(90deg); }
.chev.hide { visibility: hidden; }
.said { padding-left: 19px; color: var(--ink-2); }
.said.failed { color: var(--warn); }
.after { color: var(--muted); }
.after.good { color: var(--ok); }
.after.bad { color: var(--warn); }
.text { margin: 4px 0 0 19px; padding: 8px 10px; border-radius: 8px; background: var(--hover); color: var(--ink-2); font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
