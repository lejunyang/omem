<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { authUrl, get, onServerEvent, post } from "../../../api";
import { promptDialog } from "../../../lib/dialog";
import { COMMENT_SOURCE, COMMENT_STATUS, commentsFor, patchRows, patchState, type CommentStatus, type UiComment } from "../lib/uidesign";
import { relTime, toast } from "../../../store";
import Markdown from "../../../components/Markdown.vue";
import Skeleton from "../../../components/Skeleton.vue";

/**
 * The comments on one version and scene of a prototype (docs/v2/ui-design.md §7): number, who, what,
 * pictures, how far it got and what the prototyper said. A comment without a place on the page can be
 * added here; whoever wrote one (or started the prototype) changes its status; “按批注改” hands the open
 * ones to the prototyper as one batch, not while it is still at work.
 */
const props = defineProps<{ protoId: string; version: number; scene: string | null; /** The scene as its tab names it (its title), for the hint in the box. */ sceneLabel?: string | null; latest: number; dropped: boolean; canHandOff: boolean; busy: boolean }>();
const emit = defineEmits<{ handed: [runId: string] }>();
const all = ref<UiComment[] | null>(null);
const draft = ref("");
const sending = ref(false);
const error = ref("");
let seq = 0;
async function load() {
  const my = ++seq;
  const r = await get<{ comments: UiComment[] }>(`/api/uidesign/protos/${encodeURIComponent(props.protoId)}/comments`).catch(() => ({ comments: [] as UiComment[] }));
  if (my === seq) all.value = r.comments;
}
watch(() => props.protoId, () => { all.value = null; void load(); }, { immediate: true });
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  if (e.type === "run" || (e.type === "changed" && e.entity.startsWith("uidesign"))) {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 800);
  }
});
onBeforeUnmount(() => { ++seq; off(); clearTimeout(timer); });

const shown = computed(() => commentsFor(all.value ?? [], props.version, props.scene, props.latest).sort((a, b) => a.seq - b.seq));
const openCount = computed(() => (all.value ?? []).filter((c) => c.status === "open").length);

async function add() {
  const body = draft.value.trim();
  if (!body) return;
  sending.value = true;
  error.value = "";
  try {
    await post(`/api/uidesign/protos/${encodeURIComponent(props.protoId)}/comments`, { body, version: props.version, ...(props.scene ? { scene: props.scene } : {}) });
    draft.value = "";
    await load();
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    sending.value = false;
  }
}
async function setStatus(c: UiComment, status: Exclude<CommentStatus, "doing">) {
  try {
    await post(`/api/uidesign/comments/${encodeURIComponent(c.id)}`, { status });
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function handOff() {
  const note = await promptDialog(`把 ${Math.min(openCount.value, 50)} 条待改的批注交给处理者`, { message: "它们作为一批交给做这个原型的同一个会话，改完出新的一版、重新检查。可以补一句要求（可不写）。", placeholder: "比如：先改弹窗里的文案，按钮颜色等设计同学定", okText: "交出去" });
  if (note === null) return;
  try {
    const r = await post<{ runId: string; comments: number[] }>(`/api/uidesign/protos/${encodeURIComponent(props.protoId)}/comments/hand-off`, note.trim() ? { note: note.trim() } : {});
    toast(`已交出 ${r.comments.length} 条批注，处理者在改`, "ok", `#/runs/${r.runId}`);
    emit("handed", r.runId);
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const imgSrc = (u: string) => (u.startsWith("/api/") ? authUrl(u) : u);
</script>

<template>
  <section class="ud-comments">
    <div class="row wrap ud-c-head">
      <h3>批注<span class="muted small"> · 这一版{{ scene ? "这个场景" : "" }} {{ shown.length }} 条</span></h3>
      <span class="spacer" />
      <template v-if="canHandOff && !dropped && openCount">
        <span v-if="busy" class="small muted">处理者还在做上一个要求，做完才能再交</span>
        <button class="btn sm" :disabled="busy" @click="handOff">按批注改 · {{ openCount }} 条待改</button>
      </template>
    </div>
    <Skeleton v-if="!all" :rows="3" />
    <p v-else-if="!shown.length" class="muted small">还没有批注。在预览页右下角点“批注”可以指着页面上的元素提；这里提的不带位置。</p>
    <ol v-else class="ud-c-list">
      <li v-for="c in shown" :key="c.id" :class="c.status">
        <div class="row wrap ud-c-meta">
          <span class="ud-seq">#{{ c.seq }}</span>
          <strong>{{ c.mine ? "你" : c.author.name }}</strong>
          <span class="small muted">{{ COMMENT_SOURCE[c.source] }} · {{ relTime(c.createdAt) }}{{ c.version !== version ? ` · 第 ${c.version} 版提的` : "" }}{{ c.scene && !scene ? ` · ${c.scene}` : "" }}</span>
          <span class="spacer" />
          <span v-if="c.patch" class="badge ud-patch-tag">样式补丁</span>
          <span v-if="patchState(c)?.key === 'cannot'" class="badge warn">写不回</span>
          <span class="badge" :class="COMMENT_STATUS[c.status].tone">{{ c.patch && c.status === "done" ? "已写回" : COMMENT_STATUS[c.status].label }}{{ c.fixedIn ? ` · 第 ${c.fixedIn} 版` : "" }}</span>
        </div>
        <Markdown :source="c.body" compact :linkify="false" />
        <div v-if="c.patch" class="ud-patch">
          <p class="small muted">{{ c.patch.scope === "all" ? `改这一类${c.patch.count ? `（${c.patch.count} 个）` : ""}` : "只改这一个元素" }}<template v-if="c.patch.src"> · <code>{{ c.patch.src }}</code></template></p>
          <ul>
            <li v-for="row in patchRows(c.patch)" :key="row.prop">
              <span class="ud-pp">{{ row.label }}</span>
              <span class="ud-pv"><code class="from">{{ row.from }}</code><span class="muted" aria-label="改成"> → </span><code>{{ row.to }}</code></span>
              <span v-if="row.token" class="ud-tok" :title="`规范里的 token：${row.token}`">{{ row.token }}</span>
              <span v-else-if="row.offScale" class="small ud-off">不在档位里</span>
            </li>
          </ul>
          <p v-if="patchState(c)?.key === 'cannot'" class="small ud-cannot"><strong>写不回：</strong>{{ patchState(c)!.note || "处理者没写原因" }}。现在是一条普通批注，再按批注改时照普通批注交出。</p>
        </div>
        <code v-if="c.selector" class="small muted ud-sel" :title="c.selector">{{ c.selector }}</code>
        <div v-if="c.images.length" class="ud-c-imgs">
          <a v-for="(im, i) in c.images" :key="i" :href="imgSrc(im.url)" target="_blank" rel="noopener"><img :src="imgSrc(im.url)" :alt="im.title ?? `批注 #${c.seq} 的图`" loading="lazy" /></a>
        </div>
        <p v-if="c.reply" class="ud-reply small"><span class="muted">处理者：</span>{{ c.reply }}</p>
        <div v-if="c.canManage && !dropped" class="row ud-c-acts">
          <button v-if="c.status === 'open' || c.status === 'doing'" class="btn ghost sm" @click="setStatus(c, 'done')">标成改好了</button>
          <button v-if="c.status === 'open'" class="btn ghost sm" @click="setStatus(c, 'dropped')">不改了</button>
          <button v-if="c.status === 'done' || c.status === 'dropped'" class="btn ghost sm" @click="setStatus(c, 'open')">重新打开</button>
        </div>
      </li>
    </ol>
    <form v-if="!dropped" class="ud-c-new" @submit.prevent="add">
      <textarea v-model="draft" class="textarea" rows="2" :placeholder="`对第 ${version} 版${scene ? `的“${sceneLabel || scene}”` : ''}说点什么：哪里要改、改成什么样`" aria-label="写一条批注" @keydown.enter.ctrl.prevent="add" @keydown.enter.meta.prevent="add" />
      <p v-if="error" class="small ud-err" role="alert">{{ error }}</p>
      <div class="row"><span class="small muted">Ctrl + Enter 提交</span><span class="spacer" /><button class="btn sm primary" :disabled="sending || !draft.trim()">提批注</button></div>
    </form>
  </section>
</template>

<style scoped>
.ud-comments {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.ud-c-head h3 {
  font-size: 14px;
  font-weight: 650;
}
.ud-c-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
}
.ud-c-list > li {
  display: grid;
  gap: 6px;
  padding: 10px 0;
  border-bottom: 1px solid var(--line);
  min-width: 0;
}
.ud-c-list > li.dropped,
.ud-c-list > li.done {
  color: var(--ink-2);
}
.ud-c-meta {
  gap: 4px 8px;
}
.ud-seq {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--muted);
}
.ud-sel {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  display: block;
  min-width: 0;
}
.ud-c-imgs {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.ud-c-imgs img {
  max-width: 160px;
  max-height: 110px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  object-fit: cover;
}
.ud-patch-tag {
  background: none;
  box-shadow: inset 0 0 0 1px var(--accent);
  color: var(--accent);
}
.ud-patch {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  border-left: 2px solid var(--accent);
  background: var(--sunken);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  min-width: 0;
}
.ud-patch p {
  margin: 0;
}
.ud-patch code {
  overflow-wrap: anywhere;
}
.ud-patch ul {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 3px;
}
.ud-patch li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  font-size: 13px;
  min-width: 0;
}
.ud-pp {
  min-width: 5em;
  color: var(--ink-2);
}
.ud-pv {
  min-width: 0;
}
.ud-pv .from {
  color: var(--ink-2);
}
.ud-tok {
  padding: 0 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  font-family: var(--mono);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}
.ud-off {
  color: var(--warn);
}
.ud-cannot {
  color: var(--warn);
}
.ud-cannot strong {
  font-weight: 600;
}
.ud-reply {
  margin: 0;
  padding: 6px 10px;
  background: var(--sunken);
  border-radius: var(--radius-sm);
}
.ud-c-acts {
  gap: 4px;
}
.ud-c-new {
  display: grid;
  gap: 6px;
}
.ud-err {
  color: var(--danger);
  margin: 0;
}
</style>
