<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get } from "../api";
import { globLines, linesGlob, previewNames, setUd, type SpecEntry, type UdSettings } from "../lib/uidesign";
import { state } from "../store";
import HelpText from "./HelpText.vue";
import UiSelect from "./UiSelect.vue";

/**
 * A space's interface-design settings (docs/v2/ui-design.md §4, §6): which design spec it uses
 * (`uidesign.spec`); for a repository, how prototypes are made in it (`uidesign.repoProto`) and the mock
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
  if (isRepo.value) void get<{ sets: { id: string; name: string; space: string }[] }>("/api/mocks").then((r) => (mocks.value = r.sets)).catch(() => {});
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

      <div class="grid2">
        <div class="field">
          <span>预览转发层的 Mock 集</span>
          <UiSelect :model-value="ud.previewMock?.set ?? ''" :options="mockOptions" :search-at="8" aria-label="预览转发层的 Mock 集" @update:model-value="(v) => set(['previewMock', 'set'], v)" />
        </div>
        <label class="field"><span>选场景的地址参数</span><input :value="ud.previewMock?.param ?? ''" class="input mono" placeholder="__mock" :disabled="!ud.previewMock?.set" @change="set(['previewMock', 'param'], ($event.target as HTMLInputElement).value)" /></label>
      </div>
      <span class="hint">仓库没有自己的 Mock 运行时、页面请求和页面同源时用：预览按地址里的场景直接回 Mock 集里的变体，没配场景的请求照常转给开发服务。</span>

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
@media (max-width: 760px) {
  .grid2 {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
