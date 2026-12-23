<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { confirmDialog } from "../../../lib/dialog";
import { fmtTime, relTime, state } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import SetRow from "../../settings/components/SetRow.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { useMaterialFilters, type FilterSetting, type MaterialFilterView, type MaterialWords } from "../lib/materials";

/**
 * 插件卡上的“处理材料”（docs/v2/context/capture-privacy.md 第 5 节）：它看哪几类、能做什么，要不要让它看、看哪些空间的，
 * 没响应时怎么办。没打开之前它什么也看不到。
 */
const props = defineProps<{ plugin: { id: string; name: string; permissions: { material?: MaterialWords | null } }; readonly?: boolean }>();
const { filters, load, save, move } = useMaterialFilters();
const mine = computed(() => (filters.value ?? []).filter((f) => f.key.startsWith(`${props.plugin.id}:`)));
const open = ref(""), busy = ref(false);
onMounted(() => { if (!filters.value) void load(); });

const ON = [{ value: "off", label: "不看" }, { value: "all", label: "所有内容" }, { value: "spaces", label: "只管这些空间" }] as const;
const spaces = computed(() => state.spaces.map((s) => ({ value: s.id, label: s.name, hint: s.id })));
const face = (f: MaterialFilterView) => (f.setting.on === "all" ? "看所有内容" : f.setting.on === "spaces" ? (f.setting.spaces.length ? `看进 ${f.setting.spaces.length} 个空间的` : "还没选空间") : "没打开，什么也不看");
const several = computed(() => (filters.value ?? []).filter((f) => f.setting.on !== "off").length > 1);

async function set(f: MaterialFilterView, patch: Partial<FilterSetting>, note: string) {
  if (patch.on && patch.on !== "off" && f.setting.on === "off" && !(await confirmDialog(`让“${f.label}”看到采集进来的原文？`, {
    message: `打开以后，新收进来的内容先交给它看：${f.says.kinds.join("、")}。它会看到原文。隔离运行的插件照样能联网，omem 拦不住它把看到的发出去。\n\n选“所有内容”也包括成员自己个人空间里的。成员在账号页看得到是哪个插件、看什么。`, okText: "打开",
  }))) return;
  busy.value = true;
  await save(f, patch, note);
  busy.value = false;
}
</script>

<template>
  <div v-for="f in mine" :key="f.key" class="mat">
    <div class="line">
      <span class="k">处理材料</span>
      <span class="face" :class="{ muted: f.setting.on === 'off' }">{{ f.label }} · {{ face(f) }}</span>
      <span v-if="f.hold" class="badge warn" :title="`${f.hold.error}（从 ${fmtTime(f.hold.since)} 起）`"><Icon name="alert" :size="12" />没有响应{{ f.hold.waits ? "，内容停着没收" : "" }}</span>
      <span v-if="f.count" class="small muted num">90 天内处理过 {{ f.count }} 份<template v-if="f.averageMs !== undefined"> · 平均 {{ f.averageMs }} 毫秒</template></span>
      <button type="button" class="lnk small more" :aria-expanded="open === f.key" :aria-controls="`mat-${f.key}`" @click="open = open === f.key ? '' : f.key">{{ open === f.key ? "收起" : "设置" }}<Icon name="down" :size="13" :class="{ up: open === f.key }" /></button>
    </div>
    <p class="small muted says">看{{ f.says.kinds.join("、") }}，在{{ f.says.moments.join("、") }}；能{{ f.says.can.join("、") }}</p>
    <p v-if="f.hold" class="small warn-text says">{{ relTime(f.hold.since) }}起：{{ f.hold.error }}。{{ f.hold.waits ? "要经它处理的先不收，恢复后自动补上。" : "先照原样收着，恢复后补处理。" }}</p>
    <div v-if="open === f.key" :id="`mat-${f.key}`" class="body" :inert="readonly || undefined" :aria-busy="busy">
      <p v-if="readonly" class="muted small">只有本人能改。</p>
      <SetRow label="让它看哪些" hint="“所有内容”包括成员个人空间里的；“只管这些空间”按内容要放进哪个空间算">
        <UiSegmented :model-value="f.setting.on" size="sm" :options="ON as never" aria-label="让它看哪些" @change="(v) => set(f, { on: v as FilterSetting['on'] }, v === 'off' ? '不再经过它；已经处理过的不变' : '打开了，从新收的内容开始')" />
      </SetRow>
      <SetRow v-if="f.setting.on === 'spaces'" label="哪些空间" block>
        <UiSelect :model-value="f.setting.spaces" multiple :options="spaces" :disabled="busy" placeholder="选空间" aria-label="只管哪些空间" @change="(v) => set(f, { spaces: v as string[] }, '已保存')" />
      </SetRow>
      <SetRow label="成员不能关掉" hint="打开以后，成员对自己的内容也关不掉它，它说的更严时按它的来" :off="f.setting.on === 'off'">
        <UiCheckbox :model-value="f.setting.force" switch size="sm" :disabled="busy" aria-label="成员不能关掉" @change="(v) => set(f, { force: v }, v ? '成员不能关掉它了' : '成员可以对自己的内容关掉它')" />
      </SetRow>
      <SetRow label="没响应时" :hint="f.setting.onError === 'hold' ? '那几份先不收，也不往前读；半小时还没好就告诉你和受影响的成员' : f.redacts ? '先照原样收下，恢复后补处理；这段时间没打码的内容搜得到' : '先照原样收下，恢复后补上'" :off="f.setting.on === 'off'">
        <UiSegmented :model-value="f.setting.onError" size="sm" :options="[{ value: 'hold', label: '停住等' }, { value: 'pass', label: '先收下' }]" aria-label="没响应时" @change="(v) => set(f, { onError: v as 'hold' | 'pass' }, '已保存')" />
      </SetRow>
      <SetRow v-if="f.redacts" label="存下来之前就处理" hint="关着时，自己个人空间里那份留着原文，移到团队空间的才是处理过的；打开后自己那份也没有原文，要恢复只能从平台重新读" :off="f.setting.on === 'off'">
        <UiCheckbox :model-value="f.setting.before" switch size="sm" :disabled="busy" aria-label="存下来之前就处理" @change="(v) => set(f, { before: v }, '已保存，从新收的内容开始')" />
      </SetRow>
      <SetRow v-if="several && f.setting.on !== 'off'" label="先后" hint="几个插件依次看，后面的看到的是前面改过的">
        <span class="row">
          <button type="button" class="btn ghost sm" :disabled="busy || filters![0].key === f.key" @click="move(f, -1)">提前</button>
          <button type="button" class="btn ghost sm" :disabled="busy || filters!.at(-1)!.key === f.key" @click="move(f, 1)">挪后</button>
        </span>
      </SetRow>
      <p class="small muted">改了设置，已经收下的不会自己变。要一起改，去 设置 → 采集 → 处理 里“重新处理”。</p>
    </div>
  </div>
</template>

<style scoped>
.mat { display: grid; gap: 4px; min-width: 0; font-size: 13px; }
.line { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; color: var(--ink-2); }
.k { color: var(--ink); font-weight: 500; }
.face { min-width: 0; overflow-wrap: anywhere; }
.num { font-variant-numeric: tabular-nums; }
.more { display: inline-flex; align-items: center; gap: 2px; margin-left: auto; }
.more .up { transform: rotate(180deg); }
.says { margin: 0; overflow-wrap: anywhere; }
.body { display: grid; min-width: 0; margin-top: 4px; padding: 0 0 8px; border: 1px solid var(--line); border-radius: var(--radius-sm); }
.body > p { margin: 8px 14px 0; }
.body > .set-row { padding-left: 14px; padding-right: 14px; }
.body > .set-row:first-of-type { border-top: 0; }
</style>
