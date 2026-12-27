<script setup lang="ts">
import { computed } from "vue";
import { intIn, useSettings } from "../../settings/lib/ctx";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import SetCard from "../../settings/components/SetCard.vue";
import SetRow from "../../settings/components/SetRow.vue";

/**
 * 设置 → 检索与记忆 → 提名、核查与写作的批次: the daily and per-run limits of the learning pipeline
 * (`wiki.distill`, src/context/wiki/distill.ts). Every batch is one run of the role that does it, so these numbers
 * are what decides how much of that role's AI quota a day may take.
 */
type ScoutLimits = { batch: number; perDay: number; parallel: number };
type Limits = {
  writing: { runsPerDay: number; batch: number; dataBatch: number; pagesPerBatch: number; parallel: number; askedOnly?: boolean; personal?: boolean };
  scouts: Record<"distill-scout" | "file-scout", ScoutLimits>;
  backfill: { runsPerDay: number; batch: number };
};
const { config, saveConfig } = useSettings();
const limits = computed<Limits | null>(() => config.value.wiki?.distill ?? null);
const autoWrite = computed<boolean>(() => config.value.wiki?.autoWrite ?? true);

// PUT /api/settings replaces an object it is given, so the whole `wiki` goes back with the one number changed.
function save(next: Limits, note: string) {
  void saveConfig({ wiki: { ...config.value.wiki, distill: next } }, note);
}
function setAutoWrite(on: boolean) {
  void saveConfig({ wiki: { ...config.value.wiki, autoWrite: on } }, on ? "接着自动写 Wiki" : "先不自动写 Wiki");
}
type Counts = Exclude<keyof Limits["writing"], "askedOnly" | "personal">;
function setWhat(key: "askedOnly" | "personal", on: boolean, note: string) {
  const d = limits.value!;
  save({ ...d, writing: { ...d.writing, [key]: on } }, note);
}
function setWriting(key: Counts, e: Event, min: number, max: number, label: string) {
  const d = limits.value!;
  const v = intIn(e, min, max, d.writing[key]);
  if (v !== d.writing[key]) save({ ...d, writing: { ...d.writing, [key]: v } }, `${label}改成 ${v}`);
}
function setScout(kind: keyof Limits["scouts"], key: keyof ScoutLimits, e: Event, min: number, max: number, label: string) {
  const d = limits.value!;
  const v = intIn(e, min, max, d.scouts[kind][key]);
  if (v !== d.scouts[kind][key]) save({ ...d, scouts: { ...d.scouts, [kind]: { ...d.scouts[kind], [key]: v } } }, `${label}改成 ${v}`);
}
function setBackfill(key: keyof Limits["backfill"], e: Event, min: number, max: number, label: string) {
  const d = limits.value!;
  const v = intIn(e, min, max, d.backfill[key]);
  if (v !== d.backfill[key]) save({ ...d, backfill: { ...d.backfill, [key]: v } }, `${label}改成 ${v}`);
}
const SCOUTS: { kind: keyof Limits["scouts"]; name: string; unit: string }[] = [
  { kind: "distill-scout", name: "核查口径线索", unit: "条线索" },
  { kind: "file-scout", name: "核查以前的工作文件", unit: "份文件" },
];
</script>

<template>
  <SetCard v-if="limits" id="set-distill-limits" title="提名、核查与写作的批次" :keys="['wiki']">
    <template #help>从回答和材料里提名的东西，先核查、再按批写成页面、经验、查法和口径。这里定每天最多跑几批、一批多少条。每一批是对应角色的一次运行，批数直接决定它一天花多少 AI 额度；角色用哪个 AI 在 Agent 页改。等着的提名比写的多时，调大写作的批数；想省额度就调小，设成 0 是先停掉。</template>

    <SetRow label="自动写 Wiki" hint="想省写作的额度时先关掉。把提名写成页面、补写重点文档、查未决问题、整理目录和改抽检查出的错都停，提名照常攒着；你或同事开口要写的照写">
      <UiCheckbox :model-value="autoWrite" switch aria-label="自动写 Wiki" @change="setAutoWrite" />
    </SetRow>

    <SetRow v-if="limits.writing.askedOnly !== undefined" label="写作：只写有人问过的" hint="读材料时觉得以后会用到的页面先等着，近 30 天有人问到相近的问题再写。真处理过的事、最近有人看的页，和你点了写的不用等" :off="!autoWrite">
      <UiCheckbox :model-value="limits.writing.askedOnly" switch aria-label="只写有人问过的" @change="(on) => setWhat('askedOnly', on, on ? '页面只写有人问过的' : '没人问过的页面也写')" />
    </SetRow>
    <SetRow v-if="limits.writing.personal !== undefined" label="写作：个人空间也写页面" hint="关掉后，你和同事的个人空间不再自动长出页面；经验和口径照记，谁在自己空间里开口要写的照写" :off="!autoWrite">
      <UiCheckbox :model-value="limits.writing.personal" switch aria-label="个人空间也写页面" @change="(on) => setWhat('personal', on, on ? '个人空间也自动写页面' : '个人空间不自动写页面')" />
    </SetRow>
    <SetRow label="写作：每天最多几批" hint="0–200，花谁的 AI 额度就算谁的；一批写一个空间里的一类提名。0 是先不写，提名照常攒着" :off="!autoWrite">
      <input class="input set-num" type="number" min="0" max="200" aria-label="写作每天最多几批" :value="limits.writing.runsPerDay" @change="(e) => setWriting('runsPerDay', e, 0, 200, '写作每天的批数')" />
    </SetRow>
    <SetRow label="写作：同时最多几批" hint="1–8；一个空间一次写一批。一个账号同时写几页，看它用的 AI 最多能开几个（少占一个）；剩下的不够写一轮了，才开下一批" :off="!autoWrite || !limits.writing.runsPerDay">
      <input class="input set-num" type="number" min="1" max="8" aria-label="写作同时最多几批" :value="limits.writing.parallel" @change="(e) => setWriting('parallel', e, 1, 8, '同时写作的批数')" />
    </SetRow>
    <SetRow label="写作：一批几条提名" hint="1–50；页面、经验、查法、工作文件这几类" :off="!autoWrite">
      <input class="input set-num" type="number" min="1" max="50" aria-label="写作一批几条提名" :value="limits.writing.batch" @change="(e) => setWriting('batch', e, 1, 50, '写作一批的条数')" />
    </SetRow>
    <SetRow label="写作：口径类一批几条" hint="1–100；口径条目短，一批可以多一些" :off="!autoWrite">
      <input class="input set-num" type="number" min="1" max="100" aria-label="口径类一批几条" :value="limits.writing.dataBatch" @change="(e) => setWriting('dataBatch', e, 1, 100, '口径类一批的条数')" />
    </SetRow>
    <SetRow label="写作：一批最多写几个页面" hint="1–50；多出来的下一批先写" :off="!autoWrite">
      <input class="input set-num" type="number" min="1" max="50" aria-label="一批最多写几个页面" :value="limits.writing.pagesPerBatch" @change="(e) => setWriting('pagesPerBatch', e, 1, 50, '一批最多写的页面数')" />
    </SetRow>

    <template v-for="s in SCOUTS" :key="s.kind">
      <SetRow :label="`${s.name}：每天最多几次`" hint="0–500；0 是先停掉">
        <input class="input set-num" type="number" min="0" max="500" :aria-label="`${s.name}每天最多几次`" :value="limits.scouts[s.kind].perDay" @change="(e) => setScout(s.kind, 'perDay', e, 0, 500, `${s.name}每天的次数`)" />
      </SetRow>
      <SetRow :label="`${s.name}：一次几${s.unit}`" hint="1–50" :off="!limits.scouts[s.kind].perDay">
        <input class="input set-num" type="number" min="1" max="50" :aria-label="`${s.name}一次几${s.unit}`" :value="limits.scouts[s.kind].batch" @change="(e) => setScout(s.kind, 'batch', e, 1, 50, `${s.name}一次的数量`)" />
      </SetRow>
      <SetRow :label="`${s.name}：同时最多几次`" hint="1–8" :off="!limits.scouts[s.kind].perDay">
        <input class="input set-num" type="number" min="1" max="8" :aria-label="`${s.name}同时最多几次`" :value="limits.scouts[s.kind].parallel" @change="(e) => setScout(s.kind, 'parallel', e, 1, 8, `${s.name}同时的次数`)" />
      </SetRow>
    </template>

    <SetRow label="补提名：每天最多几次" hint="0–100；给以前的事回头提名，和每晚的回扫轮流排。0 是先停掉">
      <input class="input set-num" type="number" min="0" max="100" aria-label="补提名每天最多几次" :value="limits.backfill.runsPerDay" @change="(e) => setBackfill('runsPerDay', e, 0, 100, '补提名每天的次数')" />
    </SetRow>
    <SetRow label="补提名：一次看几件事" hint="1–50" :off="!limits.backfill.runsPerDay">
      <input class="input set-num" type="number" min="1" max="50" aria-label="补提名一次看几件事" :value="limits.backfill.batch" @change="(e) => setBackfill('batch', e, 1, 50, '补提名一次看的件数')" />
    </SetRow>
  </SetCard>
</template>
