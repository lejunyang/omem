<script setup lang="ts">
import { computed, ref } from "vue";
import { del } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import { leftOut, related, type Related, type Row } from "../lib/overview";

/** 关联的开发单、发布单，各带读到的状态；没挂到事项上的还没读过，只有名字。自动跟上的写明跟着哪张来的，能改这件事的人可以摘掉。 */
const props = defineProps<{ row: Row }>();
const more = computed(() => leftOut(props.row)), busy = ref(false);
/** 跟着同一张来的排在一起，说一遍就够；人挂的、只有名字的在最后。 */
const groups = computed(() => {
  const list = related(props.row), of = [...new Set(list.flatMap(t => t.along?.of ?? []))];
  return [...of.map(from => ({ from, tickets: list.filter(t => t.along?.of === from) })), { from: "", tickets: list.filter(t => !t.along) }].filter(g => g.tickets.length);
});
async function drop(t: Related) {
  if (!await confirmDialog(`不再跟「${t.title}」`, { message: `它是跟着${t.along!.of}来的。摘掉以后不再自动挂回来，还想跟就在事项页把它的链接挂上。`, okText: "摘掉" })) return;
  busy.value = true;
  try { await del(`/api/items/${encodeURIComponent(props.row.item.id)}/objects/${encodeURIComponent(t.along!.id)}`); }
  catch (e) { toast((e as Error).message, "error"); }
  finally { busy.value = false; }
}
</script>

<template>
  <div v-if="groups.length" class="related">
    <template v-for="g in groups" :key="g.from">
      <span v-if="g.from" class="from">跟着{{ g.from }}来的</span>
      <ul>
        <li v-for="t in g.tickets" :key="t.key">
          <span class="what">
            <span class="kind">{{ t.kindLabel }}</span>
            <a v-if="t.url" :href="t.url" target="_blank" rel="noreferrer">{{ t.title }}</a><span v-else>{{ t.title }}</span>
            <span v-if="t.status" class="st">{{ t.status }}</span>
            <span v-if="t.lost" class="badge warn" :title="t.lost">读不到</span>
          </span>
          <button v-if="t.along && row.item.canEdit" type="button" class="drop" :disabled="busy" :title="`摘掉「${t.title}」`" :aria-label="`摘掉${t.kindLabel}「${t.title}」`" @click="drop(t)"><Icon name="x" :size="12" /></button>
        </li>
      </ul>
    </template>
    <span v-if="more" class="from">还有 {{ more }} 张没跟：一件事最多自动跟 20 张</span>
  </div>
</template>

<style scoped>
.related { display: grid; gap: 3px; font-size: 12.5px; line-height: 1.5; min-width: 0; }
ul { display: grid; gap: 3px; margin: 0; padding: 0; list-style: none; min-width: 0; }
li { display: flex; align-items: flex-start; gap: 4px; min-width: 0; }
.what { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.what > * + * { margin-left: 6px; }
.kind, .from { color: var(--muted); }
.from { font-size: 12px; overflow-wrap: anywhere; }
.st { white-space: nowrap; color: var(--ink-2); }
.st::before { content: "· "; color: var(--muted); }
.drop { flex: none; display: grid; place-items: center; width: 20px; height: 20px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--muted); cursor: pointer; }
.drop:hover { color: var(--ink); background: var(--sunken); }
.drop:disabled { cursor: default; opacity: 0.6; }
@media (max-width: 760px) {
  li { align-items: center; }
  .drop { width: 32px; height: 28px; }
}
</style>
