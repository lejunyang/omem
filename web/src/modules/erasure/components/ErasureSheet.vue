<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { get, post } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { fmtTime, toast } from "../../../store";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import LeftoverList from "./LeftoverList.vue";
import { countByKind, erasureTitle, historyText, kindText, paragraphsText, scopeText, stageOf, stepsOf, type Erasure, type ErasedItem } from "../lib/erasure";

/**
 * 一次删除的回执（`GET /api/erasures/:id`）：到哪一步、还能不能反悔、哪些页面还没重写、两次没写好要他看的是哪几段、
 * 删了什么、哪里还有。还没做完时隔几秒再看一次。
 */
const props = defineProps<{ id: string }>();
const emit = defineEmits<{ close: []; changed: [] }>();
const e = ref<Erasure | null>(null), failed = ref(""), now = ref(Date.now()), busy = ref("");
let seq = 0, timer: ReturnType<typeof setTimeout> | undefined;
const show = (got: Erasure) => {
  e.value = got;
  now.value = Date.now();
  clearTimeout(timer);
  const working = got.sweeping || (got.status === "hidden" && !got.canUndo) || got.items?.some((i) => i.state === "rewriting");
  if (working || got.canUndo) timer = setTimeout(load, working ? 4000 : 30_000);
};
async function load() {
  const mine = ++seq;
  try {
    const got = await get<Erasure>(`/api/erasures/${encodeURIComponent(props.id)}`);
    if (mine === seq) [failed.value] = ["", show(got)];
  } catch (x) {
    if (mine === seq) failed.value = (x as Error).message;
  }
}
watch(() => props.id, () => { e.value = null; void load(); }, { immediate: true });
onBeforeUnmount(() => { seq++; clearTimeout(timer); });

async function act(what: "undo" | "now" | "rewrite", said: string) {
  busy.value = what;
  try {
    await post(`/api/erasures/${encodeURIComponent(props.id)}/${what}`);
    toast(said, "ok");
  } catch (x) {
    toast((x as Error).message, "error");
  }
  await load();
  busy.value = "";
  emit("changed");
}
async function undo() {
  if (await confirmDialog("反悔这次删除？", { message: "删掉的都放回原处，页面恢复成原来的样子，“不再采集”也一起取消。", okText: "都恢复" })) void act("undo", "都恢复了");
}
async function wipe() {
  if (await confirmDialog("现在就擦掉？", { message: "不等到时间了，马上擦掉原文、索引、附件和由它写出来的内容。擦掉以后不能反悔。", okText: "现在就擦", danger: true })) void act("now", "正在擦");
}

const stage = computed(() => stageOf(e.value!, now.value));
const steps = computed(() => stepsOf(e.value!));
const items = computed(() => e.value?.items ?? []);
const stuck = computed(() => items.value.filter((i) => i.state === "stuck"));
const again = computed(() => items.value.filter((i) => i.class === "shared" && ["masked", "rewrite", "rewriting", "rewritten"].includes(i.state) && (i.kind === "page" || i.kind === "memory")));
const gone = computed(() => items.value.filter((i) => i.class === "target" || i.class === "only"));
const named = computed(() => gone.value.filter((i) => i.title));
const found = computed(() => Object.values(e.value?.receipt.found ?? {}).reduce((a, b) => a + b, 0));
const beyond = computed(() => (e.value?.receipt.beyond ?? []).filter((b) => b.what !== "stuck" && b.what !== "rewrite"));
const linkOf = (i: ErasedItem) => (i.kind === "page" ? `/wiki/${i.id.split("/").map(encodeURIComponent).join("/")}` : i.kind === "memory" ? `/memory?id=${encodeURIComponent(i.id)}` : null);
const AGAIN: Partial<Record<ErasedItem["state"], [string, string]>> = { rewritten: ["写好了", "ok"], rewriting: ["正在写", "accent"], masked: ["等着重写", ""], rewrite: ["等着重写", ""] };
</script>

<template>
  <SideSheet :label="e ? `删除：${erasureTitle(e)}` : '一次删除'" tag="删除" :width="640" @close="emit('close')">
    <Skeleton v-if="!e && !failed" variant="text" :rows="6" />
    <div v-else-if="!e" class="row wrap small"><span class="warn-text">没读到：{{ failed }}</span><button type="button" class="btn sm" @click="load">再试一次</button></div>
    <div v-else class="one">
      <header>
        <h2>{{ erasureTitle(e) }}</h2>
        <p class="stage" :class="stage.tone" aria-live="polite">{{ stage.text }}</p>
        <p class="small muted">{{ scopeText(e.scope) }}</p>
        <p v-if="e.reason" class="small muted">写的原因：{{ e.reason }}</p>
      </header>
      <ol v-if="e.status !== 'restored'" class="steps">
        <li v-for="s in steps" :key="s.label" :class="s.state"><i /><strong class="small">{{ s.label }}</strong><span class="small muted">{{ s.note }}</span></li>
      </ol>
      <p v-else class="small muted">{{ fmtTime(e.restoredAt) }} 反悔的，删掉的都放回了原处。</p>
      <div v-if="e.canUndo" class="row wrap acts">
        <button type="button" class="btn primary" :class="{ busy: busy === 'undo' }" :disabled="!!busy" @click="undo">反悔，都恢复</button>
        <button type="button" class="btn ghost danger" :disabled="!!busy" @click="wipe">{{ busy === "now" ? "正在擦…" : "现在就擦，不能反悔" }}</button>
      </div>

      <section v-if="stuck.length" class="look">
        <h3>要你看的</h3>
        <p class="small">写了两次，还是带着删掉的原文，或者没写成。先停下了，那几段继续遮着。你可以自己改掉它们，或者再试一次。</p>
        <ul>
          <li v-for="i in stuck" :key="`${i.kind}:${i.id}`">
            <span class="what"><strong>{{ i.title ?? `一个${kindText(i.kind)}` }}</strong><span class="small muted">{{ kindText(i.kind) }}<template v-if="i.kind === 'page' && i.paragraphs?.length"> · {{ paragraphsText(i.paragraphs) }}</template></span></span>
            <router-link v-if="linkOf(i)" :to="linkOf(i)!" class="btn sm">去改</router-link>
          </li>
        </ul>
        <div><button type="button" class="btn sm" :disabled="!!busy" @click="act('rewrite', '又在写了，写好会显示在这里')">{{ busy === "rewrite" ? "正在交办…" : "再试一次" }}</button></div>
      </section>

      <section v-if="again.length">
        <h3>去掉依据再写的</h3>
        <p class="small muted">{{ e.status === "hidden" ? "擦掉以后才开始写，反悔就不写了。" : e.toRewrite ? "夜里 1 点到 7 点写。" : "都写好了。" }}<button v-if="e.status === 'erased' && e.toRewrite" type="button" class="lnk" :disabled="!!busy" @click="act('rewrite', '开始写了，写好会显示在这里')">不等夜里，现在就重写</button></p>
        <ul>
          <li v-for="i in again" :key="`${i.kind}:${i.id}`">
            <span class="what"><router-link v-if="i.title && linkOf(i)" :to="linkOf(i)!">{{ i.title }}</router-link><span v-else>{{ i.title ?? `一条${kindText(i.kind)}` }}</span><span class="small muted">{{ kindText(i.kind) }}</span></span>
            <span class="badge" :class="AGAIN[i.state]![1]">{{ AGAIN[i.state]![0] }}</span>
          </li>
        </ul>
      </section>

      <section v-if="gone.length && e.status !== 'restored'">
        <h3>删了什么</h3>
        <p class="small">{{ countByKind(gone) }}<template v-if="found">；另外从 {{ found }} 条运行、判断这类记录里清掉了带出来的几段</template>。</p>
        <p v-if="e.receipt.history" class="small">{{ historyText(e.receipt.history) }}</p>
        <ul v-if="named.length" class="names small">
          <li v-for="i in named.slice(0, 30)" :key="`${i.kind}:${i.id}`"><span class="what">{{ i.title }}<span class="muted">{{ kindText(i.kind) }}</span></span></li>
        </ul>
        <p v-if="named.length > 30" class="small muted">还有 {{ named.length - 30 }} 条。</p>
        <p v-if="e.canUndo" class="small muted">这些名字只在还能反悔时显示，擦掉以后也一起没有了。</p>
      </section>
      <section v-if="beyond.length && e.status !== 'restored'">
        <h3>哪里还有</h3>
        <LeftoverList :rows="beyond" />
      </section>
    </div>
  </SideSheet>
</template>

<style scoped>
.one { display: grid; gap: 20px; min-width: 0; }
header, section { display: grid; gap: 6px; min-width: 0; }
h2 { margin: 0; font-size: 18px; font-weight: 650; line-height: 1.4; overflow-wrap: anywhere; }
h3 { margin: 0; font-size: 14px; font-weight: 650; }
p { margin: 0; overflow-wrap: anywhere; }
.stage { font-size: 14px; }
.stage.accent { color: var(--accent); }
.stage.warn { color: var(--warn); }
.stage.ok { color: var(--ok); }
.steps { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.steps li { display: grid; gap: 1px; min-width: 0; overflow-wrap: anywhere; }
.steps i { height: 4px; margin-bottom: 5px; border-radius: 2px; background: var(--line-strong); }
.steps .done i { background: var(--ok); }
.steps .now i { background: var(--accent); }
.steps .stuck i { background: var(--warn); }
.acts { gap: 8px; }
ul { list-style: none; margin: 0; padding: 0; }
li { min-width: 0; }
section > ul > li { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 0; font-size: 14px; }
section > ul > li + li { border-top: 1px solid var(--line); }
.names > li { padding: 6px 0; font-size: 13px; }
.what { display: grid; gap: 1px; min-width: 0; overflow-wrap: anywhere; }
li .btn, li .badge { flex: none; }
.look { padding: 12px 14px; border-radius: var(--radius); background: var(--warn-soft); }
.look h3 { color: var(--warn); }
.lnk { margin-left: 4px; }
</style>
