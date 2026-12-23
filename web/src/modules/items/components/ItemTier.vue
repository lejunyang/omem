<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { get, onServerEvent, onServerResync, post, put } from "../../../api";
import { fmtTime, toast } from "../../../store";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * 这件需求是哪一级（docs/v2/loops/team-tracking.md 3.1）：现在的级别、谁定的，能改、能让 omem 重新定。
 * 个人事项和关了团队跟踪时不显示。
 */
type Tier = {
  current: { id: string | null; label: string | null; by: string | null; byLabel: string; at: string; missing: boolean } | null;
  options: { id: string; label: string; hint: string }[];
};
type Page = { tier: Tier | null; can: { edit: boolean } };
const props = defineProps<{ itemId: string }>();
const page = ref<Page | null>(null), loading = ref(true), busy = ref(false), error = ref("");
let seq = 0;
async function load() {
  const request = ++seq, id = props.itemId;
  try {
    const r = await get<Page>(`/api/tracking/items/${id}/tier`);
    if (request === seq) { page.value = r; error.value = ""; }
  } catch (e) {
    // 团队跟踪关着时接口不存在。
    if (request === seq && (e as { status?: number }).status !== 404) error.value = (e as Error).message;
  } finally {
    if (request === seq) loading.value = false;
  }
}
watch(() => props.itemId, () => { page.value = null; loading.value = true; busy.value = false; error.value = ""; void load(); }, { immediate: true });
const off = onServerEvent((e) => { if (e.type === "changed" && e.entity === "item" && e.id === props.itemId) void load(); });
const resync = onServerResync(() => void load());
onBeforeUnmount(() => { ++seq; off(); resync(); });

const current = computed(() => page.value?.tier?.current ?? null);
const options = computed(() => (page.value?.tier?.options ?? []).map((o) => ({ value: o.id, label: o.label, hint: o.hint })));
const by = computed(() => {
  const c = current.value;
  if (!c) return "还没定级";
  if (!c.id) return "拿不准，选一个或补充说明后重新定级";
  return `${c.byLabel}定的 · ${fmtTime(c.at)}`;
});

async function send(run: (id: string) => Promise<Page & { outcome?: string }>) {
  const id = props.itemId;
  busy.value = true; error.value = "";
  try {
    const r = await run(id);
    if (id !== props.itemId) return;
    ++seq; page.value = r;
    if (r.outcome === "unsure") toast("拿不准是哪一级，级别没改");
    if (r.outcome === "none") toast("没有能自动定级的办法：没配决策模型，插件和固定条件也没对上");
  } catch (e) {
    if (id === props.itemId) error.value = (e as Error).message;
  } finally {
    if (id === props.itemId) busy.value = false;
  }
}
const choose = (tier: string) => send((id) => put(`/api/tracking/items/${id}/tier`, { tier }));
const regrade = () => send((id) => post(`/api/tracking/items/${id}/tier/grade`, {}));
</script>

<template>
  <Skeleton v-if="loading" :rows="2" />
  <p v-else-if="error && !page" class="error small" role="alert">{{ error }}</p>
  <section v-else-if="page?.tier" class="item-tier" aria-label="级别">
    <div class="section-title">级别</div>
    <div class="row">
      <UiSelect v-if="page.can.edit" :model-value="current?.id ?? ''" :options="options" :disabled="busy" placeholder="选一级" aria-label="级别" @update:model-value="(v) => choose(String(v))" />
      <strong v-else-if="current?.label">{{ current.label }}</strong>
      <span v-if="current?.missing" class="badge warn">级别已不在清单里（{{ current.id }}）</span>
      <span class="muted small">{{ by }}</span>
      <span class="spacer" />
      <button v-if="page.can.edit" type="button" class="btn ghost sm" :disabled="busy" @click="regrade">{{ busy ? "处理中…" : "重新定级" }}</button>
    </div>
    <p v-if="error" class="error small" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.item-tier .row { flex-wrap: wrap; gap: 8px; align-items: center; }
</style>
