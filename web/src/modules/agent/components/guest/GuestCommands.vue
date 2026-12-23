<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { get } from "../../../../api";
import Icon from "../../../../ui/Icon.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import WordTags from "../../../../ui/WordTags.vue";
import { allowOf, allowText, blankRow, declaredCommands, queryOptions, rowsOf, type AllowRow, type CommandQueries, type GuestAllow } from "../../lib/guest-mode";

/**
 * 能跑的命令 of a guest profile (`guest.allow`): one card per command with the subcommand groups it may use.
 * The groups are picked from the queries the command's plugin lists, or typed. `owner`: others only read it.
 */
const props = defineProps<{ modelValue: GuestAllow[] | undefined; owner: boolean }>();
const emit = defineEmits<{ "update:modelValue": [value: GuestAllow[]] }>();

// Commands a credential plugin declares; without any the command is typed and the server checks it on save.
const declared = ref<{ value: string; label: string; hint: string }[] | null>(null);
onMounted(async () => {
  if (!props.owner) return;
  try {
    const r = await get<{ credentials: { name: string; commands: string[] }[] }>("/api/credentials");
    declared.value = declaredCommands(r.credentials ?? []);
  } catch {
    declared.value = [];
  }
});
const commandOptions = (current: string) => {
  const list = declared.value ?? [];
  return current && !list.some((o) => o.value === current) ? [...list, { value: current, label: current, hint: "没有凭据插件声明" }] : list;
};

// Rows keep what is being typed; the profile gets the parsed list.
const rows = ref<AllowRow[]>(rowsOf(props.modelValue));
watch(() => props.modelValue, (allow) => {
  if (JSON.stringify(allow ?? []) !== JSON.stringify(allowOf(rows.value))) rows.value = rowsOf(allow);
});
function setRows(next: AllowRow[]) {
  rows.value = next;
  emit("update:modelValue", allowOf(next));
}
const editRow = (i: number, p: Partial<AllowRow>) => setRows(rows.value.map((r, j) => (j === i ? { ...r, ...p } : r)));

type Listed = { state: "loading" | "ready" | "failed"; queries: CommandQueries[]; error?: string };
const listed = ref<Record<string, Listed>>({});
async function load(command: string) {
  if (!props.owner || !command || listed.value[command]) return;
  listed.value[command] = { state: "loading", queries: [] };
  try {
    const { queries } = await get<{ queries: CommandQueries[] }>(`/api/credentials/queries?command=${encodeURIComponent(command)}`);
    listed.value[command] = { state: "ready", queries };
  } catch (e) {
    listed.value[command] = { state: "failed", queries: [], error: (e as Error).message };
  }
}
watch([rows, declared], () => {
  // A typed name is looked up only once it is one of the declared commands.
  for (const r of rows.value) if (declared.value?.some((o) => o.value === r.command)) void load(r.command);
}, { immediate: true });
// Open where something is set when the form is shown; clearing a field does not fold it under the cursor.
const unfolded = rows.value.map((r) => !!(r.except.length || r.lead));
const pickable = (r: AllowRow) => queryOptions(listed.value[r.command]?.queries ?? [], r.subcommands);
</script>

<template>
  <div class="field">
    <span>能跑的命令</span>
    <template v-if="owner">
      <div v-for="(r, i) in rows" :key="i" class="cmd">
        <div class="cmd-head">
          <UiSelect v-if="declared?.length" :model-value="r.command" :options="commandOptions(r.command)" placeholder="选命令" size="sm" width="180px" :aria-label="`第 ${i + 1} 条的命令`" @change="(v) => editRow(i, { command: v as string })" />
          <input v-else class="input sm mono name" :value="r.command" placeholder="命令名，如 acct" :aria-label="`第 ${i + 1} 条的命令`" @input="editRow(i, { command: ($event.target as HTMLInputElement).value })" />
          <UiSegmented :model-value="r.readOnly ? 'read' : 'ask'" size="sm" :aria-label="`第 ${i + 1} 条的写操作`" :options="[{ value: 'read', label: '只能查询' }, { value: 'ask', label: '写操作要审批' }]" @change="(v) => editRow(i, { readOnly: v === 'read' })" />
          <button type="button" class="btn ghost sm icon cmd-x" :aria-label="`移除第 ${i + 1} 条`" title="移除" @click="setRows(rows.filter((_, j) => j !== i))"><Icon name="x" :size="14" /></button>
        </div>
        <div class="field">
          <span>能用哪些子命令</span>
          <WordTags :model-value="r.subcommands" :label="`第 ${i + 1} 条能用的子命令`" :placeholder="r.subcommands.length ? '再加一个' : '不填就是全部，如 log、user get'" :max="200" :max-length="200" @update:model-value="(v) => editRow(i, { subcommands: v })" />
          <div v-if="listed[r.command]" class="row wrap small">
            <!-- `multiple` with nothing chosen: the list stays open to take several in a row; each goes up to the tags. -->
            <UiSelect v-if="pickable(r).length" multiple :model-value="[]" size="sm" width="200px" placeholder="＋ 从查询清单里选" :options="pickable(r)" :aria-label="`给第 ${i + 1} 条加几组查询`" @change="(v) => editRow(i, { subcommands: [...r.subcommands, ...(v as string[])] })" />
            <span v-if="listed[r.command].state === 'loading'" class="muted">正在读查询清单…</span>
            <span v-else-if="listed[r.command].state === 'failed'" class="err">{{ listed[r.command].error }}，可以直接填</span>
          </div>
        </div>
        <details :open="unfolded[i]">
          <summary class="small muted">排除和参数</summary>
          <div class="field">
            <span>不含</span>
            <WordTags :model-value="r.except" :label="`第 ${i + 1} 条排除的子命令`" placeholder="上面范围里不给用的，如 user export" :max="200" :max-length="200" @update:model-value="(v) => editRow(i, { except: v })" />
          </div>
          <label class="field">
            <span>子命令前可带的参数</span>
            <input class="input sm mono" :value="r.lead" placeholder="--site= --json" :aria-label="`第 ${i + 1} 条的子命令前可带的参数`" @input="editRow(i, { lead: ($event.target as HTMLInputElement).value })" />
            <small class="hint">用空格分隔，要带值的以 <code>=</code> 结尾。限定或排除了子命令时，前面出现别的参数会被拒绝。</small>
          </label>
        </details>
      </div>
      <div class="row wrap small">
        <button type="button" class="btn ghost sm" @click="setRows([...rows, blankRow()])"><Icon name="plus" :size="13" />加一个命令</button>
        <span v-if="declared && !declared.length" class="muted">还没有凭据插件声明命令，名字保存时由服务端核对。</span>
      </div>
    </template>
    <ul v-else-if="modelValue?.length" class="read">
      <li v-for="a in modelValue" :key="allowText(a)">{{ allowText(a) }}</li>
    </ul>
    <span v-else class="muted small">一条都没有</span>
    <small class="hint">填一组就包含它下面的全部子命令。是不是查询由凭据插件逐条判断，查询用本人的登录直接跑；本人没有可用登录时，可用成员开放的登录。</small>
  </div>
</template>

<style scoped>
.cmd {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: var(--sunken);
}
.cmd-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.name {
  width: 180px;
}
.cmd-x {
  margin-left: auto;
}
.cmd :deep(.word) {
  background: var(--hover);
}
summary {
  cursor: pointer;
}
details[open] > .field {
  margin-top: 8px;
}
.err {
  color: var(--danger);
}
.read {
  display: grid;
  gap: 4px;
  margin: 0;
  padding-left: 18px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
</style>
