<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get } from "../../../api";
import { moduleOn } from "../../../lib/caps";
import { globLines, linesGlob, previewNames, setUd, type SpecEntry, type SpecScopeSetting, type UdSettings } from "../lib/uidesign";
import { state } from "../../../store";
import HelpText from "../../../components/HelpText.vue";
import Icon from "../../../components/Icon.vue";
import UiSelect from "../../../components/UiSelect.vue";

/**
 * A space's interface-design settings (docs/v2/ui-design.md §4, §6): which design spec it uses
 * (`uidesign.spec`) and other specs for some folders or pages (`uidesign.specs`); for a repository, how prototypes are made in it (`uidesign.repoProto`) and the mock
 * set its preview answers from (`uidesign.previewMock`); for a business space, the prototype workspace
 * for standalone pages (`uidesign.playground`). Edits go into the space's settings being edited and are
 * saved with the rest of the space (the server checks them then); emptied fields are dropped.
 */
const props = defineProps<{ settings: Record<string, any>; kind: string; spaceId: string; parentId?: string | null }>();
const ud = computed<UdSettings>(() => (props.settings.uidesign ?? {}) as UdSettings);
function set(path: string[], value: unknown) {
  const next = setUd(props.settings.uidesign, path, value);
  if (next) props.settings.uidesign = next;
  else delete props.settings.uidesign;
}
const isRepo = computed(() => props.kind === "repo");

const specs = ref<SpecEntry[]>([]);
onMounted(() => void get<{ specs: SpecEntry[] }>("/api/uidesign/specs").then((r) => (specs.value = r.specs)).catch(() => {}));
const parentSpec = computed(() => {
  const p = state.spaces.find((s) => s.id === props.parentId);
  return (p?.settings?.uidesign as UdSettings | undefined)?.spec ?? null;
});
const specOptions = computed(() => {
  const names = specs.value.map((s) => s.name);
  const cur = ud.value.spec;
  return [
    { value: "", label: isRepo.value && props.parentId ? `跟所属业务空间（${parentSpec.value ?? "它也没有"}）` : "不用设计规范" },
    ...names.map((n) => ({ value: n, label: n, hint: specs.value.find((s) => s.name === n)?.extends ? `继承 ${specs.value.find((s) => s.name === n)!.extends}` : undefined })),
    ...(cur && !names.includes(cur) ? [{ value: cur, label: cur, hint: "不在知识库里" }] : []),
  ];
});

// Other specs for some folders or pages (`uidesign.specs`): rows edited here, a row without a spec kept
// on the page only (the server drops nothing it gets: every row it gets has its spec).
type ScopeRow = { key: number; spec: string; label: string; paths: string; pages: string; maxWidth: string };
let rowKey = 0;
const toRows = (list: SpecScopeSetting[] | undefined): ScopeRow[] =>
  (list ?? []).map((e) => ({ key: ++rowKey, spec: e.spec ?? "", label: e.label ?? "", paths: globLines(e.paths), pages: globLines(e.pages), maxWidth: e.maxWidth ? String(e.maxWidth) : "" }));
const fromRows = (rows: ScopeRow[]): SpecScopeSetting[] =>
  rows.filter((r) => r.spec).map((r) => {
    const width = Number(r.maxWidth);
    return {
      spec: r.spec,
      ...(r.label.trim() ? { label: r.label.trim() } : {}),
      ...(linesGlob(r.paths).length ? { paths: linesGlob(r.paths) } : {}),
      ...(linesGlob(r.pages).length ? { pages: linesGlob(r.pages) } : {}),
      // A number input: what is not a whole positive number the server names on save.
      ...(r.maxWidth.trim() && Number.isFinite(width) ? { maxWidth: width } : {}),
    };
  });
const rows = ref<ScopeRow[]>(toRows(ud.value.specs));
let written = JSON.stringify(ud.value.specs ?? []);
// The settings read again (after saving): take what the server kept.
watch(() => JSON.stringify(ud.value.specs ?? []), (now) => {
  if (now !== written) (rows.value = toRows(ud.value.specs)), (written = now);
});
function writeRows() {
  const list = fromRows(rows.value);
  written = JSON.stringify(list);
  set(["specs"], list);
}
function editRow(i: number, field: Exclude<keyof ScopeRow, "key">, value: string) {
  rows.value[i] = { ...rows.value[i], [field]: value };
  writeRows();
}
function addRow() {
  rows.value.push({ key: ++rowKey, spec: "", label: "", paths: "", pages: "", maxWidth: "" });
}
function removeRow(i: number) {
  rows.value.splice(i, 1);
  writeRows();
}
const scopeSpecOptions = (cur: string) => {
  const names = specs.value.map((s) => s.name);
  return [
    { value: "", label: "选一份规范" },
    ...names.map((n) => ({ value: n, label: n, hint: specs.value.find((s) => s.name === n)?.extends ? `继承 ${specs.value.find((s) => s.name === n)!.extends}` : undefined })),
    ...(cur && !names.includes(cur) ? [{ value: cur, label: cur, hint: "不在知识库里" }] : []),
  ];
};
/** A repository with no setting of its own follows its business space's specs, scoped ones too. */
const parentScopes = computed(() => {
  const p = state.spaces.find((s) => s.id === props.parentId);
  return ((p?.settings?.uidesign as UdSettings | undefined)?.specs ?? []).length;
});

const proto = computed(() => ud.value.repoProto ?? {});
const commands = computed(() => previewNames(props.settings.previewCommands as string | undefined));
const commandOptions = computed(() => {
  const cur = proto.value.command;
  return [{ value: "", label: "不做仓库原型" }, ...commands.value.map((n) => ({ value: n, label: n })), ...(cur && !commands.value.includes(cur) ? [{ value: cur, label: cur, hint: "预览命令里没有这一条" }] : [])];
});

const ground = computed(() => (typeof ud.value.playground === "string" ? { space: ud.value.playground } : ud.value.playground ?? null));
const repoOptions = computed(() => [{ value: "", label: "不用独立页面" }, ...state.spaces.filter((s) => s.kind === "repo").map((s) => ({ value: s.id, label: s.name, hint: s.id }))]);
const groundCommands = computed(() => previewNames(state.spaces.find((s) => s.id === ground.value?.space)?.settings?.previewCommands as string | undefined));

const mocks = ref<{ id: string; name: string; space: string }[]>([]);
onMounted(() => {
  if (isRepo.value && moduleOn("mocks")) void get<{ sets: { id: string; name: string; space: string }[] }>("/api/mocks").then((r) => (mocks.value = r.sets)).catch(() => {});
});
const mockOptions = computed(() => {
  const cur = ud.value.previewMock?.set;
  return [{ value: "", label: "不在预览转发层回 Mock" }, ...mocks.value.map((m) => ({ value: m.id, label: m.name || m.id, hint: m.id })), ...(cur && !mocks.value.some((m) => m.id === cur) ? [{ value: cur, label: cur, hint: "看不到这个 Mock 集" }] : [])];
});
</script>

<template>
  <div class="ud-set">
    <div class="field">
      <span>设计规范</span>
      <UiSelect :model-value="ud.spec ?? ''" :options="specOptions" aria-label="这个空间用的设计规范" @update:model-value="(v) => set(['spec'], v)" />
      <span class="hint">检查、出原型和设计助理都照它来。规范在数据目录的 <code>library/_uidesign/&lt;名字&gt;/</code> 下，在“设计 → 规范”里看和改。</span>
    </div>

    <div class="field">
      <span>按目录或页面用别的规范</span>
      <span class="hint">一个仓库里两端都有时（比如 PC 端和移动端 H5）各配一份：源码按目录（仓库里的相对路径），页面按地址或视口宽度；从上往下先中的那行算数，都不中用上面那份。<template v-if="isRepo && parentId && !ud.spec && !rows.length && parentScopes">现在跟所属业务空间的 {{ parentScopes }} 行；这里加了就整个用这里的。</template></span>
      <div v-for="(row, i) in rows" :key="row.key" class="scope">
        <div class="scope-head">
          <UiSelect class="scope-spec" :model-value="row.spec" :options="scopeSpecOptions(row.spec)" :aria-label="`第 ${i + 1} 行用的规范`" @update:model-value="(v) => editRow(i, 'spec', String(v))" />
          <input :value="row.label" class="input" placeholder="名字，如 移动端 H5" :aria-label="`第 ${i + 1} 行的名字`" @change="editRow(i, 'label', ($event.target as HTMLInputElement).value)" />
          <button type="button" class="btn sm icon ghost" :aria-label="`去掉第 ${i + 1} 行`" title="去掉这一行" @click="removeRow(i)"><Icon name="x" :size="14" /></button>
        </div>
        <div class="grid2">
          <label class="field"><span>目录（一行一个）</span><textarea :value="row.paths" class="textarea mono" rows="2" placeholder="wap/**&#10;libs/h5_lib" @change="editRow(i, 'paths', ($event.target as HTMLTextAreaElement).value)" /></label>
          <label class="field"><span>页面地址（一行一个）</span><textarea :value="row.pages" class="textarea mono" rows="2" placeholder="/m/**&#10;*.m.example.com/**" @change="editRow(i, 'pages', ($event.target as HTMLTextAreaElement).value)" /></label>
        </div>
        <label class="scope-width"><span>视口不超过</span><input :value="row.maxWidth" class="input set-num" type="number" min="1" step="1" placeholder="不限" aria-label="视口宽度上限（px）" @change="editRow(i, 'maxWidth', ($event.target as HTMLInputElement).value)" /><span>px 的页面也用它</span></label>
        <span v-if="!row.spec" class="hint warn">选了规范这一行才会保存。</span>
      </div>
      <div><button type="button" class="btn sm" @click="addRow"><Icon name="plus" :size="14" /> 加一行</button></div>
    </div>

    <template v-if="isRepo">
      <div class="field">
        <span>仓库原型：带 Mock 起开发服务的预览命令</span>
        <UiSelect v-if="commands.length" :model-value="proto.command ?? ''" :options="commandOptions" aria-label="仓库原型的预览命令" @update:model-value="(v) => set(['repoProto', 'command'], v)" />
        <span v-else class="hint">先在上面的“预览命令”里写一条（如 <code>原型: pnpm dev:mock</code>），这里再选它。</span>
        <HelpText>在这个仓库的真实页面上改出原型：从主干开分支 proto/&lt;原型&gt;，处理者只改下面列的目录，每一版跑快速检查、逐个场景截图检查。仓库用什么 Mock 方案不限，说清下面几项就行。</HelpText>
      </div>
      <template v-if="proto.command">
        <div class="grid2">
          <label class="field"><span>场景参数</span><input :value="proto.sceneParam ?? ''" class="input mono" placeholder="__mock=preset:{scene}" @change="set(['repoProto', 'sceneParam'], ($event.target as HTMLInputElement).value)" /><span class="hint">要含 <code>{scene}</code>；以 / 开头时放在页面路径前面。</span></label>
          <label class="field"><span>快速检查命令</span><input :value="proto.quickCheck ?? ''" class="input mono" placeholder="pnpm typecheck" @change="set(['repoProto', 'quickCheck'], ($event.target as HTMLInputElement).value)" /><span class="hint">每一版都跑，10 分钟上限。</span></label>
        </div>
        <div class="grid2">
          <label class="field"><span>原型可以改的目录（一行一个）</span><textarea :value="globLines(proto.paths)" class="textarea mono" rows="3" placeholder="apps/web/src/**&#10;mock/**" @change="set(['repoProto', 'paths'], linesGlob(($event.target as HTMLTextAreaElement).value))" /><span class="hint">改了别处的那一版整版不收。</span></label>
          <label class="field"><span>场景清单或场景文件（一行一个）</span><textarea :value="globLines(proto.scenes)" class="textarea mono" rows="3" placeholder="mock/scenes/**/*.ts" @change="set(['repoProto', 'scenes'], linesGlob(($event.target as HTMLTextAreaElement).value))" /><span class="hint">处理者加场景时改这里。</span></label>
        </div>
        <div class="grid2">
          <label class="field"><span>仓库自己的原型做法（技能名）</span><input :value="proto.skill ?? ''" class="input mono" placeholder="shop-prototype" @change="set(['repoProto', 'skill'], ($event.target as HTMLInputElement).value)" /></label>
          <label class="field"><span>转正时用的技能</span><input :value="proto.promote?.skill ?? ''" class="input mono" placeholder="shop-promote" @change="set(['repoProto', 'promote', 'skill'], ($event.target as HTMLInputElement).value)" /></label>
        </div>
        <label class="field"><span>转正时加的检查命令</span><input :value="proto.promote?.check ?? ''" class="input mono" placeholder="pnpm build && node scripts/no-mock-in-dist.js" @change="set(['repoProto', 'promote', 'check'], ($event.target as HTMLInputElement).value)" /><span class="hint">和上面的检查命令连成一条，用来确认线上产物里没有 Mock 和演示代码。</span></label>
      </template>

      <template v-if="moduleOn('mocks')">
        <div class="grid2">
          <div class="field">
            <span>预览转发层的 Mock 集</span>
            <UiSelect :model-value="ud.previewMock?.set ?? ''" :options="mockOptions" :search-at="8" aria-label="预览转发层的 Mock 集" @update:model-value="(v) => set(['previewMock', 'set'], v)" />
          </div>
          <label class="field"><span>选场景的地址参数</span><input :value="ud.previewMock?.param ?? ''" class="input mono" placeholder="__mock" :disabled="!ud.previewMock?.set" @change="set(['previewMock', 'param'], ($event.target as HTMLInputElement).value)" /></label>
        </div>
        <span class="hint">仓库没有自己的 Mock 运行时、页面请求和页面同源时用：预览按地址里的场景直接回 Mock 集里的变体，没配场景的请求照常转给开发服务。</span>
      </template>

      <label class="field"><span>只改样式的交办可以改的路径（一行一个）</span><textarea :value="globLines(ud.fixPaths)" class="textarea mono" rows="3" placeholder="src/**/*.vue&#10;src/styles/**" @change="set(['fixPaths'], linesGlob(($event.target as HTMLTextAreaElement).value))" /><span class="hint">检查页“交给修复”按这些路径限住改动，改了别处的那一轮整轮作废。不填就不能在这个仓库交给修复。</span></label>
    </template>

    <template v-else>
      <div class="field">
        <span>独立页面的原型工作区</span>
        <UiSelect :model-value="ground?.space ?? ''" :options="repoOptions" :search-at="8" aria-label="独立页面的原型工作区" @update:model-value="(v) => set(v ? ['playground', 'space'] : ['playground'], v || undefined)" />
        <HelpText>和现有代码没关系的页面做成原型工作区里的一个独立页面，数据写死在页面里。工作区是团队自己维护的仓库空间（预装组件库和各页面模式的样板），照 omem 仓库里的示例建。</HelpText>
      </div>
      <div v-if="ground?.space" class="grid2">
        <div class="field">
          <span>工作区的预览命令</span>
          <UiSelect :model-value="ground.command ?? ''" :options="[{ value: '', label: '第一条' }, ...groundCommands.map((n) => ({ value: n, label: n }))]" aria-label="工作区的预览命令" @update:model-value="(v) => set(['playground', 'command'], v)" />
        </div>
        <label class="field"><span>切状态的地址参数</span><input :value="ground.stateParam ?? ''" class="input mono" placeholder="state" @change="set(['playground', 'stateParam'], ($event.target as HTMLInputElement).value)" /></label>
        <label class="field"><span>快速检查命令</span><input :value="ground.quickCheck ?? ''" class="input mono" placeholder="pnpm build" @change="set(['playground', 'quickCheck'], ($event.target as HTMLInputElement).value)" /></label>
      </div>
    </template>
  </div>
</template>

<style scoped>
.ud-set {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.grid2 {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
}
.hint {
  font-size: 12px;
  color: var(--muted);
}
.hint.warn {
  color: var(--warn);
}
.scope {
  display: grid;
  gap: 8px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
}
.scope-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
}
.scope-width {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: var(--ink-2);
}
@media (max-width: 760px) {
  .grid2 {
    grid-template-columns: minmax(0, 1fr);
  }
  .scope-head {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .scope-head .input {
    grid-column: 1 / -1;
    grid-row: 2;
  }
}
</style>
