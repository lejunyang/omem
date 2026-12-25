<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, post, put } from "../../../api";
import { hasCap, hasPerm, moduleOn } from "../../../lib/caps";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import RichText from "../../../ui/RichText.vue";
import { confirmDialog } from "../../../lib/dialog";
import { fmtTime, toast } from "../../../store";

/**
 * “归到团队空间的” (src/context/sources/intake/member-moves.ts), in 采集设置 → 已采集的内容: what of mine is in a team space now,
 * who reads it there and why, and taking it back into my personal space. `host`: the owner's; whether his are filed, and
 * the ones waiting for him, are set in 归档规则.
 */
const props = defineProps<{ host: boolean }>();
type Doc = { id: string; title: string; uri: string; space: string; spaceName: string; access: string; at: string; reason: string; pages: number; returnable: boolean; review?: "draft" | "personal" };
type Dir = { token: string; label: string };
type Waiting = { id: string; title: string; uri: string; target: string; targetName: string; reason: string };
type Prefs = { ask: boolean; skipDirs: Dir[]; dirs: Dir[]; waiting: Waiting[] };
type Homing = { on: boolean; active: boolean; spaces: string[]; byAccess: boolean };
const REVIEW = { draft: "草稿", personal: "个人内容" };
const whoReads = (d: Doc) => (d.access === "lark-access" ? "飞书里有权限的人能看全文" : d.access === "restricted" ? "只有指定的人能看" : `能看“${d.spaceName}”的人都能看`);
const archive = computed(() => moduleOn("intake") && hasCap("rules.view") && hasPerm("agents.manage"));
type Page = { items: Doc[]; total: number; spaces: { id: string; name: string; n: number }[] };

const SIZE = 30;
const data = ref<Page | null>(null);
const space = ref("");
const offset = ref(0);
const picked = ref<string[]>([]);
const busy = ref(false);
let seq = 0;

const spaceOptions = computed(() => [
  { value: "", label: "全部空间" },
  ...(data.value?.spaces ?? []).map((s) => ({ value: s.id, label: `${s.name}（${s.n}）` })),
]);
const returnable = computed(() => (data.value?.items ?? []).filter((d) => d.returnable));

// ---------------------------------------------------------------- settings and what waits for a yes
const prefs = ref<Prefs | null>(null);
/** Absent: there is no team space this member's documents could go to. */
const homing = ref<Homing | null>(null);
const addable = computed(() => (prefs.value?.dirs ?? []).filter((d) => !prefs.value!.skipDirs.some((s) => s.token === d.token)));
async function loadPrefs() {
  try {
    const [p, c] = await Promise.all([
      get<Prefs>("/api/me/team-documents/settings"),
      get<{ capture: { teamHoming?: Homing } }>("/api/lark/doc-capture"),
    ]);
    prefs.value = p;
    homing.value = c.capture.teamHoming ?? null;
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function change(run: () => Promise<unknown>, note: string) {
  busy.value = true;
  try {
    await run();
    toast(note, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
  busy.value = false;
}
const saveHoming = (patch: { teamHoming?: boolean; teamHomingByAccess?: boolean }, note: string) =>
  change(async () => (homing.value = (await put<{ capture: { teamHoming?: Homing } }>("/api/lark/doc-capture", patch)).capture.teamHoming ?? null), note);
const savePrefs = (patch: { ask?: boolean; skipDirs?: Dir[] }, note: string) =>
  change(async () => (prefs.value = await put<Prefs>("/api/me/team-documents/settings", patch)), note);
function skip(token: string) {
  const dir = addable.value.find((d) => d.token === token);
  if (dir) void savePrefs({ skipDirs: [...prefs.value!.skipDirs, dir] }, "这里的文档不再归到团队空间");
}
async function decide(d: Waiting, file: boolean) {
  await change(async () => {
    const r = await post<{ results: { ok: boolean; error?: string }[] }>("/api/me/team-documents/decide", { ids: [d.id], file });
    if (!r.results[0].ok) throw new Error(r.results[0].error);
  }, file ? `已归到${d.targetName}` : "已留在你的个人空间");
  await Promise.all([loadPrefs(), load()]);
}

async function load(from = offset.value) {
  const mine = ++seq;
  offset.value = from;
  picked.value = [];
  data.value = null;
  const q = new URLSearchParams({ limit: String(SIZE), offset: String(from), ...(space.value ? { space: space.value } : {}) });
  try {
    const page = await get<Page>(`/api/me/team-documents?${q}`);
    if (mine === seq) data.value = page;
  } catch (e) {
    if (mine === seq) toast((e as Error).message, "error");
  }
}
function filter(to: string) {
  space.value = to;
  void load(0);
}
function pickAll() {
  picked.value = picked.value.length === returnable.value.length ? [] : returnable.value.map((d) => d.id);
}
async function takeBack() {
  const docs = returnable.value.filter((d) => picked.value.includes(d.id));
  if (!docs.length) return;
  const cited = docs.filter((d) => d.pages).length;
  const message = "移回后只有你能读，之后不会再自动归到团队空间。" + (cited ? `其中 ${cited} 篇被团队空间的页面引用，移回后别人打不开这些引用。` : "");
  const title = docs.length === 1 ? `把「${docs[0].title}」移回我的个人空间？` : `把选中的 ${docs.length} 篇移回我的个人空间？`;
  if (!(await confirmDialog(title, { message, okText: "移回" }))) return;
  busy.value = true;
  try {
    const r = await post<{ results: { ok: boolean; error?: string }[] }>("/api/me/team-documents/return", { ids: docs.map((d) => d.id) });
    const failed = r.results.filter((x) => !x.ok);
    toast(`移回了 ${r.results.length - failed.length} 篇${failed.length ? `；${failed.length} 篇没移成：${failed[0].error}` : ""}`, failed.length ? "error" : "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
  space.value = "";
  await load(0);
  busy.value = false;
}
onMounted(() => Promise.all([load(0), props.host ? undefined : loadPrefs()]));
</script>

<template>
  <section class="team-docs stack">
    <p class="muted small note">{{ host ? "从你的个人空间归到团队空间的，能看那个空间的人都能看。" : "你的飞书文档里属于团队业务的，和你设成“可以共享”的会话，会归到团队空间，能看那个空间的人都能看。" }}不想放过去的可以移回来，移回后只在你的个人空间。<template v-if="host && archive">自动归档的开关和等你定的，在<router-link to="/rules/archive">归档规则</router-link>。</template></p>
    <Skeleton v-if="!host && !prefs" :rows="2" />
    <div v-else-if="prefs && homing" class="card pad stack tight">
      <div class="row wrap set">
        <div class="stack tight grow">
          <span>团队的文档归入团队空间</span>
          <span class="muted small">写好了的、属于{{ homing.spaces.join("、") }}的飞书文档，从你的个人空间移到那里。草稿停止改动 3 天后再看，个人内容留下。{{ homing.on && !homing.active ? "现在没有生效：管理员关了自动归位。" : "" }}</span>
        </div>
        <UiCheckbox :model-value="homing.on" switch size="sm" :disabled="busy" aria-label="团队的文档归入团队空间" @change="(v) => saveHoming({ teamHoming: v }, v ? '团队的文档会归入团队空间' : '你的文档都留在个人空间')" />
      </div>
      <template v-if="homing.on">
        <div class="row wrap set">
          <div class="stack tight grow">
            <span>归过去之前先问我</span>
            <span class="muted small">打开后只列在下面等你点头，不自动移。</span>
          </div>
          <UiCheckbox :model-value="prefs.ask" switch size="sm" :disabled="busy" aria-label="归过去之前先问我" @change="(v) => savePrefs({ ask: v }, v ? '之后归过去之前先问你' : '之后写好了就归过去')" />
        </div>
        <div class="row wrap set">
          <div class="stack tight grow">
            <span>移过去后只给飞书里有权限的人看</span>
            <span class="muted small">打开后，之后移过去的文档只有飞书里能看这篇的人读得到全文，其他人只看到标题，没连飞书的人看不到。已经移过去的不变。</span>
          </div>
          <UiCheckbox :model-value="homing.byAccess" switch size="sm" :disabled="busy" aria-label="移过去后只给飞书里有权限的人看" @change="(v) => saveHoming({ teamHomingByAccess: v }, v ? '之后移过去的文档按飞书权限显示' : '之后移过去的文档空间里的人都能看')" />
        </div>
        <div v-if="prefs.dirs.length || prefs.skipDirs.length" class="stack tight set">
          <span>这些知识库目录里的都别归</span>
          <UiSelect v-if="addable.length" model-value="" :options="addable.map((d) => ({ value: d.token, label: d.label }))" :search-at="8" size="sm" width="min(100%, 320px)" placeholder="选一个目录…" aria-label="加一个别归的知识库目录" :disabled="busy" @change="(v) => skip(v as string)" />
          <div v-for="d in prefs.skipDirs" :key="d.token" class="row wrap dir">
            <span class="small grow">{{ d.label }}</span>
            <button class="btn ghost sm" :disabled="busy" @click="savePrefs({ skipDirs: prefs!.skipDirs.filter((x) => x.token !== d.token) }, '已移除')">移除</button>
          </div>
        </div>
      </template>
    </div>
    <div v-if="prefs?.waiting.length" class="card pad list">
      <strong class="small">等你点头的 {{ prefs.waiting.length }} 篇</strong>
      <div v-for="d in prefs.waiting" :key="d.id" class="row wrap doc">
        <div class="body">
          <router-link :to="`/sources/${d.id}`">{{ d.title }}</router-link>
          <p class="small muted">建议归到 {{ d.targetName }}</p>
          <RichText tag="p" class="small" :text="d.reason" />
        </div>
        <div class="row acts">
          <button class="btn ghost sm" :disabled="busy" @click="decide(d, false)">留下</button>
          <button class="btn sm primary" :disabled="busy" @click="decide(d, true)">归过去</button>
        </div>
      </div>
    </div>
    <Skeleton v-if="!data" :rows="3" />
    <div v-else-if="!data.total && !space" class="card pad muted small">还没有你的东西归到团队空间。有了之后会列在这里{{ host ? "" : "，每周一也会发一条汇总给你" }}。</div>
    <template v-else>
      <div class="row wrap bar">
        <UiSelect :model-value="space" :options="spaceOptions" size="sm" width="min(100%, 240px)" aria-label="按空间筛" @update:model-value="(v) => filter(v as string)" />
        <span class="spacer" />
        <button v-if="returnable.length > 1" class="btn ghost sm" :disabled="busy" @click="pickAll">{{ picked.length === returnable.length ? "全不选" : "全选本页" }}</button>
        <button class="btn sm primary" :disabled="busy || !picked.length" @click="takeBack">移回我的个人空间<template v-if="picked.length">（{{ picked.length }}）</template></button>
      </div>
      <div class="card pad list">
        <div v-for="d in data.items" :key="d.id" class="doc">
          <UiCheckbox v-if="d.returnable" v-model="picked" :value="d.id" size="sm" :disabled="busy" :aria-label="`选择${d.title}`" />
          <span v-else class="gap" />
          <div class="body">
            <router-link :to="`/sources/${d.id}`">{{ d.title }}</router-link>
            <span v-if="d.review" class="badge warn flag">可能不该在团队里：{{ REVIEW[d.review] }}</span>
            <p class="small muted">现在在 {{ d.spaceName }} · {{ whoReads(d) }} · {{ fmtTime(d.at) }}<template v-if="d.pages"> · {{ d.pages }} 个页面引用</template><template v-if="/^https?:/.test(d.uri)"> · <a :href="d.uri" target="_blank" rel="noopener noreferrer">打开原文</a></template></p>
            <span v-if="!d.returnable" class="badge">{{ d.reason }}</span>
            <RichText v-else tag="p" class="small" :text="d.reason" />
          </div>
        </div>
      </div>
      <div v-if="data.total > SIZE" class="row wrap bar">
        <span class="muted small">{{ offset + 1 }}–{{ offset + data.items.length }}，共 {{ data.total }} 篇</span>
        <span class="spacer" />
        <button class="btn ghost sm" :disabled="busy || !offset" @click="load(offset - SIZE)">上一页</button>
        <button class="btn ghost sm" :disabled="busy || offset + SIZE >= data.total" @click="load(offset + SIZE)">下一页</button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.note { margin: 0; }
.tight { gap: 2px; }
.card.tight { gap: 8px; }
.bar { gap: 8px; }
.list { display: grid; min-width: 0; }
.doc { display: flex; gap: 10px; align-items: flex-start; padding: 10px 0; min-width: 0; overflow-wrap: anywhere; }
.doc + .doc { border-top: 1px solid var(--line); }
.doc p { margin: 4px 0 0; }
.body { flex: 1; min-width: 0; }
.gap { width: 16px; flex: none; }
.grow { flex: 1; min-width: 0; }
.set { gap: 8px; min-width: 0; }
.set + .set { border-top: 1px solid var(--line); padding-top: 6px; }
.dir { gap: 8px; min-width: 0; overflow-wrap: anywhere; }
.acts { gap: 6px; flex: none; }
.flag { margin-left: 8px; }
</style>
