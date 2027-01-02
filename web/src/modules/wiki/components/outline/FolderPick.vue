<script setup lang="ts">
import { ref, watch } from "vue";
import { get } from "../../../../api";
import Icon from "../../../../ui/Icon.vue";
import Skeleton from "../../../../ui/Skeleton.vue";

/** 从材料目录里选一个目录：一层一层往下点。存的是目录编号，显示的是名字。 */
const folder = defineModel<string>({ required: true });
const props = defineProps<{ space: string; label: string }>();
type Step = { key: string; title: string };
type Entry = Step & { hasChildren: boolean; count: number };
const open = ref(false);
const at = ref("");
const path = ref<Step[]>([]);
const list = ref<Entry[] | null>(null);
const name = ref("");
const error = ref("");
let seq = 0;
async function load(key: string) {
  const mine = ++seq;
  at.value = key;
  list.value = null;
  error.value = "";
  try {
    const r = await get<{ path: Step[]; nodes: Entry[] }>(`/api/sources/tree?${new URLSearchParams({ space: props.space, node: key })}`);
    if (mine !== seq) return;
    path.value = r.path;
    list.value = r.nodes.filter(n => n.hasChildren);
  } catch (e) {
    if (mine === seq) (list.value = []), (error.value = (e as Error).message);
  }
}
// 存着的编号没有名字，取一次它所在的路径。
watch([() => props.space, folder], async ([space, key]) => {
  if (!key) { name.value = ""; return; }
  const known = list.value?.find(n => n.key === key)?.title ?? path.value.find(n => n.key === key)?.title;
  if (known) { name.value = known; return; }
  name.value = key;
  const r = await get<{ path: Step[] }>(`/api/sources/tree?${new URLSearchParams({ space, node: key })}`).catch(() => null);
  if (folder.value === key && r?.path.length) name.value = r.path.at(-1)!.title;
}, { immediate: true });
function toggle() {
  open.value = !open.value;
  if (open.value) void load("");
}
function choose(key: string) {
  folder.value = key;
  open.value = false;
}
</script>

<template>
  <div class="pick">
    <button type="button" class="btn sm chosen" :aria-expanded="open" :aria-label="label" @click="toggle">
      <Icon name="folder" :size="14" /><span>{{ name || "选一个目录" }}</span>
    </button>
    <div v-if="open" class="box small">
      <div class="crumbs">
        <button type="button" class="link" @click="load('')">全部材料</button>
        <template v-for="p in path" :key="p.key"><span class="muted">/</span><button type="button" class="link" @click="load(p.key)">{{ p.title }}</button></template>
      </div>
      <Skeleton v-if="!list" variant="lines" :rows="3" />
      <div v-else-if="error" role="alert">{{ error }}</div>
      <div v-else-if="!list.length" class="muted">{{ at ? "下面没有更细的目录了。" : "这个空间还没有材料目录。" }}</div>
      <div v-for="n in list ?? []" :key="n.key" class="line">
        <button type="button" class="link grow" @click="load(n.key)">{{ n.title }}</button>
        <span class="muted">{{ n.count }}</span>
        <button type="button" class="btn sm ghost" :aria-label="`选 ${n.title}`" @click="choose(n.key)">选它</button>
      </div>
      <button v-if="at" type="button" class="btn sm" @click="choose(at)">就选“{{ path.at(-1)?.title ?? at }}”</button>
    </div>
  </div>
</template>

<style scoped>
.pick { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; min-width: 0; }
.chosen { justify-self: start; max-width: 100%; }
.chosen span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.box { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; max-height: 260px; overflow-y: auto; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; }
.box > .btn { justify-self: start; }
.crumbs, .line { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; min-width: 0; }
.line { flex-wrap: nowrap; }
.grow { flex: 1; min-width: 0; }
.link { padding: 3px 0; border: 0; background: none; color: var(--accent); font: inherit; text-align: left; overflow-wrap: anywhere; cursor: pointer; }
.link:hover { text-decoration: underline; }
</style>
