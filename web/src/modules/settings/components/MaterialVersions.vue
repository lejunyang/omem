<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get } from "../../../api";
import { fmtTime } from "../../../store";
import UiSelect from "../../../ui/UiSelect.vue";
import { intIn, useSettings } from "../lib/ctx";
import SetCard from "./SetCard.vue";
import SetRow from "./SetRow.vue";

/**
 * How long the text a material had before it was changed is kept (src/context/sources/versions.ts,
 * `materials.versions.days`): 0 not at all, null for good.
 */
type Usage = { count: number; bytes: number; since: string | null };
const { config, saveConfig } = useSettings();
const usage = ref<Usage | null>(null);
onMounted(async () => { usage.value = await get<Usage>("/api/sources/versions").catch(() => null); });

const PRESETS = [
  { value: "0", label: "不留" }, { value: "30", label: "30 天" }, { value: "90", label: "90 天" }, { value: "180", label: "半年" },
  { value: "365", label: "一年" }, { value: "730", label: "两年" }, { value: "always", label: "一直留" }, { value: "own", label: "自己填天数" },
];
const days = computed<number | null>(() => config.value.materials.versions.days);
const own = ref(false);
const choice = computed(() => {
  const v = days.value === null ? "always" : String(days.value);
  return own.value || !PRESETS.some((p) => p.value === v) ? "own" : v;
});
const save = (v: number | null) => saveConfig({ materials: { versions: { days: v } } }, "已保存旧版的保留时长");
function choose(v: string) {
  own.value = v === "own";
  if (!own.value) void save(v === "always" ? null : Number(v));
}
const size = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`);
const now = computed(() => {
  const u = usage.value;
  if (!u) return "";
  return u.count ? `现在留着 ${u.count.toLocaleString()} 份，占 ${size(u.bytes)}，最早的一份是 ${fmtTime(u.since!)} 换下来的` : "现在还没有留下的旧版";
});
</script>

<template>
  <SetCard v-if="config.materials?.versions" id="set-material-versions" title="材料的旧版" :keys="['materials']">
    <template #help>文档、网页、笔记被改之前，先把旧的文字存一份，以后评测和回看时能拿到当时的内容。只存在这台机器上，压缩后按内容去重。聊天只会往后加、代码有 Git，都不另存。删除材料时，它的旧版一起删。</template>
    <SetRow label="旧版留多久" :hint="now">
      <UiSelect :model-value="choice" :options="PRESETS" aria-label="旧版留多久" width="9rem" @update:model-value="choose" />
      <input v-if="choice === 'own'" class="input set-num" type="number" min="1" max="36500" aria-label="保留天数" placeholder="天数" :value="days ?? ''" @change="(e) => save(intIn(e, 1, 36500, 365))" />
    </SetRow>
  </SetCard>
</template>
