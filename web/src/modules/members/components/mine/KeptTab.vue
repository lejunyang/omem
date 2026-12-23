<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { get, put } from "../../../../api";
import { relTime, fmtTime, state, toast } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { kindLabel, scopeLabel, scopesFor, timeRange, TIMES, whoReads, type Kept, type Scope } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";
import TeamDocuments from "../TeamDocuments.vue";

/**
 * 已经收的：在自己个人空间里的（GET /api/lark/my-capture/kept，一页一页拿），和归到团队空间的（TeamDocuments.vue，能移回）。
 * 每行右边是这一份能做的事：现在只有给谁看。
 */
const props = defineProps<{ ownerSees: boolean }>();
const { team, goto, decide, info } = useMyMaterial();
const kind = ref<"" | Kept["kind"]>(""), time = ref(""), find = ref(""), label = ref("");
/** 认账号密码的三个固定标签，和这一页上见过的（处理插件贴的）。 */
const labels = computed(() => [{ value: "", label: "不限标签" }, ...[...new Set(["含账号或密钥", "含证件号", "含银行卡号", ...(items.value ?? []).flatMap((k) => k.labels ?? []), ...(label.value ? [label.value] : [])])].map((l) => ({ value: l, label: l }))]);
const items = ref<Kept[] | null>(null), next = ref<string | null>(null), more = ref(false), failed = ref("");
const KINDS = [{ value: "" as const, label: "全部" }, { value: "chat" as const, label: "会话" }, { value: "doc" as const, label: "文档" }, { value: "event" as const, label: "日程" }, { value: "meeting" as const, label: "妙记" }];
let seq = 0;
async function load(after?: string) {
  const mine = ++seq;
  if (after) more.value = true;
  else items.value = null;
  const q = new URLSearchParams({ ...(kind.value ? { kind: kind.value } : {}), ...timeRange(time.value), ...(find.value.trim() ? { q: find.value.trim() } : {}), ...(label.value ? { label: label.value } : {}), ...(after ? { after } : {}) });
  try {
    const page = await get<{ items: Kept[]; next: string | null }>(`/api/lark/my-capture/kept?${q}`);
    if (mine !== seq) return;
    items.value = after ? [...(items.value ?? []), ...page.items] : page.items;
    next.value = page.next;
    failed.value = "";
  } catch (e) {
    if (mine === seq) failed.value = (e as Error).message;
  }
  if (mine === seq) more.value = false;
}
watch([kind, time, label], () => void load());
let typing: ReturnType<typeof setTimeout> | undefined;
watch(find, () => { clearTimeout(typing); typing = setTimeout(() => void load(), 300); });
onBeforeUnmount(() => clearTimeout(typing));
onMounted(() => { if (!team.value) void load(); });
watch(team, (t) => { if (!t && !items.value) void load(); });

const owner = computed(() => (props.ownerSees ? state.me?.ownerName?.trim() || "omem 的主人" : null));
const busy = ref("");
async function setScope(k: Kept, scope: Scope) {
  busy.value = k.id;
  if (k.target) {
    // 会话和文档：以后收的也照这样。
    if (await decide(k.target, { name: k.title, scope }, `${scopeLabel(scope)}：这份和以后收的都这样`)) Object.assign(k, { scope, said: true });
  } else {
    try {
      await put("/api/range", { kind: "source", id: k.id, range: scope });
      Object.assign(k, { scope, said: true });
      toast(`改成${scopeLabel(scope)}了`, "ok");
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  busy.value = "";
}
</script>

<template>
  <div class="stack">
    <UiSegmented :model-value="team ? 'team' : 'mine'" size="sm" class="where" aria-label="放在哪里的" :options="[{ value: 'mine', label: '在我的个人空间' }, { value: 'team', label: '归到了团队空间' }]" @change="(v) => goto('kept', v === 'team' ? 'team' : undefined)" />
    <TeamDocuments v-if="team" :host="info!.reads.host" />
    <template v-else>
      <div class="bar">
        <UiSegmented v-model="kind" size="sm" aria-label="看哪一类" :options="KINDS" />
        <UiSelect v-model="time" size="sm" width="130px" aria-label="什么时候的" :options="TIMES" />
        <UiSelect v-model="label" size="sm" width="150px" aria-label="贴了哪个标签的" :options="labels" />
        <input v-model="find" class="input sm find" type="search" placeholder="搜名字" aria-label="搜会话名、文档标题" />
      </div>
      <section class="card">
        <Skeleton v-if="!items && !failed" class="pad" :rows="6" />
        <div v-else-if="failed" class="pad row wrap small"><span class="warn-text">没读到：{{ failed }}</span><button type="button" class="btn sm" @click="load()">再试一次</button></div>
        <p v-else-if="!items!.length" class="pad small muted none">{{ kind || time || label || find.trim() ? "没有对得上的。换个条件看看。" : "还没有从你的飞书收来的东西。在“收什么”里打开以后，新的内容会列在这里。" }}</p>
        <div v-for="k in items ?? []" :key="k.id" class="kept" :aria-busy="busy === k.id">
          <div class="what">
            <router-link class="clamp2" :to="`/sources/${k.id}`" :title="k.title">{{ k.title }}</router-link>
            <span v-if="k.labels?.length" class="tags"><span v-for="l in k.labels" :key="l" class="badge">{{ l }}</span></span>
            <span class="small muted meta"><span>{{ kindLabel(k.what) }}</span><span>在你的个人空间</span><span>{{ whoReads(k, owner) }}</span><span :title="fmtTime(k.updatedAt)">{{ relTime(k.updatedAt) }}更新</span><span v-if="k.url"><a :href="k.url" target="_blank" rel="noopener noreferrer">打开原文</a></span></span>
          </div>
          <div class="acts">
            <UiSelect :model-value="k.scope" size="sm" width="124px" :disabled="!!busy" :aria-label="`${k.title}给谁看`" :options="scopesFor(k)" @change="(v) => setScope(k, v)" />
          </div>
        </div>
      </section>
      <div v-if="next" class="row more"><button type="button" class="btn sm" :disabled="more" @click="load(next!)">{{ more ? "正在读…" : "再看更早的" }}</button></div>
      <p v-if="items?.length" class="small muted none">一个会话算一份，以前按月存的历史和里面发的文件跟它一起改。</p>
    </template>
  </div>
</template>

<style scoped>
.where { justify-self: start; }
.bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.find { flex: 1 1 160px; min-width: 0; max-width: 260px; }
.tags { display: flex; flex-wrap: wrap; gap: 4px; }
.pad { padding: 14px 18px; }
.none { margin: 0; }
.kept { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 6px 14px; padding: 11px 18px; }
.kept + .kept { border-top: 1px solid var(--line); }
.what { display: grid; gap: 2px; min-width: 0; font-size: 14px; }
.meta { display: flex; flex-wrap: wrap; overflow-wrap: anywhere; }
.meta > span + span::before { content: "·"; margin: 0 5px; }
.acts { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; }
.more { justify-content: center; }
@media (max-width: 720px) {
  .kept { grid-template-columns: minmax(0, 1fr); padding: 11px 14px; }
  .acts { justify-content: flex-start; }
  .find { max-width: none; }
}
</style>
