<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, put } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { STATUS_LABEL, countFacts, factKey, filterFacts, pluginLabel, readWarning, sortFacts, type FactStatus, type OperationEffect, type OperationFact } from "../lib/operation-facts";
import { toast } from "../../../store";
import OperationFactRow from "./OperationFactRow.vue";
import SetCard from "./SetCard.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import VirtualList from "../../../ui/VirtualList.vue";

/**
 * 设置 → 安全 → 操作认定 (`GET` / `PUT /api/security/operation-facts`, src/kernel/agent/commands/operation-facts.ts): the
 * operations credential plugins describe, and whether the owner decided each only reads or changes things.
 * One line each: what it is (the plugin's label, else the key), the key in monospace, who decided and how,
 * how often it was met and how often a read decision saved a card; the two other states as buttons. Pending
 * first. Calling one read-only whose key has a write verb asks first. Only the owner reads these; anyone else
 * does not see the card.
 */
const facts = ref<OperationFact[] | null>(null);
const loadError = ref("");
const hidden = ref(false);
const status = ref<FactStatus | "all">("all");
const plugin = ref("");
const query = ref("");
/** The row being saved, and a refusal under its row, by fact key. */
const busy = ref("");
const rowError = ref<Record<string, string>>({});
/** Plugin id → name (`GET /api/plugins`), for the plugin filter and the rows; the key stands in without it. */
const pluginNames = ref<Record<string, string>>({});

async function load() {
  loadError.value = "";
  try {
    facts.value = (await get<{ facts: OperationFact[] }>("/api/security/operation-facts")).facts;
  } catch (e) {
    if ((e as { status?: number }).status === 403 || (e as { status?: number }).status === 404) hidden.value = true;
    else loadError.value = (e as Error).message;
  }
}
onMounted(() => {
  void load();
  get<{ id: string; name: string }[]>("/api/plugins").then((list) => { pluginNames.value = Object.fromEntries(list.map((p) => [p.id, p.name])); }).catch(() => {});
});

const counts = computed(() => countFacts(facts.value ?? []));
const pluginKeys = computed(() => [...new Set((facts.value ?? []).map((f) => f.plugin))].sort());
const pluginOf = (key: string) => pluginLabel(key, pluginNames.value, pluginKeys.value);
const pluginOptions = computed(() => [{ value: "", label: "全部插件" }, ...pluginKeys.value.map((k) => ({ value: k, label: pluginOf(k), hint: k }))]);
const statusOptions = computed(() => (["all", "pending", "read", "write"] as const).map((s) => ({
  value: s, label: s === "all" ? `全部 ${counts.value.all}` : `${STATUS_LABEL[s]} ${counts.value[s]}`,
})));
const shown = computed(() => sortFacts(filterFacts(facts.value ?? [], { status: status.value, plugin: plugin.value, query: query.value })));
/** Filters only once there is something to filter. */
const filtering = computed(() => counts.value.all > 6 || pluginKeys.value.length > 1);

async function decide(f: OperationFact, effect: OperationEffect | null) {
  const key = factKey(f);
  if (effect === "read") {
    const warn = readWarning(f);
    if (warn && !(await confirmDialog(warn.title, { message: warn.message, okText: "认定为只读" }))) return;
  }
  busy.value = key;
  rowError.value = { ...rowError.value, [key]: "" };
  try {
    facts.value = (await put<{ facts: OperationFact[] }>("/api/security/operation-facts", { facts: [{ plugin: f.plugin, op: f.op, effect }] })).facts;
    const name = f.label || f.op;
    toast(effect === null ? `已撤销认定：${name}` : `已认定为${STATUS_LABEL[effect]}：${name}`, "ok");
  } catch (e) {
    rowError.value = { ...rowError.value, [key]: (e as Error).message };
  } finally {
    busy.value = "";
  }
}
</script>

<template>
  <SetCard v-if="!hidden" id="set-operation-facts" title="操作认定">
    <template #help>凭据插件把每次受保护的命令说成一类操作，你认定一次它是只读还是会改东西。认定为只读的，之后这类调用不再发卡片问你，也可以按只读的规矩借给同事；认定为写操作的，照旧每次问。</template>
    <template v-if="counts.pending" #aside><span class="badge warn">{{ counts.pending }} 条待认定</span></template>
    <div v-if="loadError" class="set-link" role="alert"><span class="grow">读不到操作认定：{{ loadError }}</span><button class="btn sm" @click="load">重试</button></div>
    <div v-else-if="!facts" class="set-pad"><Skeleton variant="list" :rows="3" /></div>
    <p v-else-if="!facts.length" class="set-pad small muted of-empty">
      还没有要认定的操作。凭据插件说不准某类调用只读还是会改东西时，这类调用会列在这里等你认定；你在命令审批卡片上选过“只读，以后这类不用问”或“是写操作”的，也记在这里。
    </p>
    <div v-else class="set-pad of">
      <div v-if="filtering" class="of-filters">
        <UiSegmented v-model="status" size="sm" aria-label="按认定筛选" :options="statusOptions" />
        <UiSelect v-if="pluginKeys.length > 1" v-model="plugin" size="sm" width="160px" aria-label="按插件筛选" :options="pluginOptions" />
        <input v-if="counts.all > 6" v-model="query" class="input sm of-search" type="search" placeholder="搜名称或操作键" aria-label="搜操作" />
      </div>
      <p v-if="!shown.length" class="small muted">没有符合筛选的操作。</p>
      <VirtualList v-if="shown.length > 200" :items="shown" :item-key="factKey" :estimate="96" role="list" aria-label="操作认定">
        <template #default="{ item }">
          <OperationFactRow :fact="item" :plugin="pluginOf(item.plugin)" :busy="busy === factKey(item)" :disabled="!!busy" :error="rowError[factKey(item)]" @decide="(e) => decide(item, e)" />
        </template>
      </VirtualList>
      <div v-else class="of-list" role="list" aria-label="操作认定">
        <OperationFactRow v-for="f in shown" :key="factKey(f)" :fact="f" :plugin="pluginOf(f.plugin)" :busy="busy === factKey(f)" :disabled="!!busy" :error="rowError[factKey(f)]" @decide="(e) => decide(f, e)" />
      </div>
    </div>
  </SetCard>
</template>

<style scoped>
.of {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.of-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.of-search {
  flex: 1 1 160px;
  max-width: 240px;
  min-width: 0;
}
.of-list {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.of-empty {
  line-height: 1.6;
}
</style>
