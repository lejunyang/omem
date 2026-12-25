<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get, put } from "../../../../api";
import { state, toast } from "../../../../store";
import HelpText from "../../../../ui/HelpText.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import type { MyFilter } from "../../../plugins/lib/materials";

/**
 * 正在看我材料的插件（GET /api/my/material-filters）：是哪个、看什么、谁打开的；自己能加一个，也能对自己的内容关掉不是
 * 强制的。一个也没有装的时候这一块不出现。
 */
const list = ref<MyFilter[] | null>(null), failed = ref(""), busy = ref("");
async function load() {
  try {
    list.value = (await get<{ filters: MyFilter[] }>("/api/my/material-filters")).filters;
    failed.value = "";
  } catch (e) {
    failed.value = (e as Error).message;
  }
}
onMounted(load);
/** 和主人设的一样时不单独记。 */
async function set(f: MyFilter, on: boolean, before = f.mine?.before ?? false) {
  busy.value = f.key;
  try {
    await put(`/api/my/material-filters/${encodeURIComponent(f.key)}`, on === !!f.owner && !before ? null : { on, before });
    toast(on ? "从新采集的内容开始经过它" : "你的内容不再经过它", "ok");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
  busy.value = "";
}
const who = (f: MyFilter) => (!f.owner ? (f.mine?.on ? "你自己加的" : "没在看你的") : `${state.me && state.me.role !== "owner" ? "omem 的主人" : "你在设置里"}打开的，${f.owner.spaces ? `只看进${f.owner.spaces.map((s) => `「${s}」`).join("、")}的` : "看所有内容"}${f.owner.force ? "，必须经过" : ""}`);
</script>

<template>
  <section v-if="failed || !list || list.length" class="card set-card">
    <header class="set-card-head">
      <h3 class="set-title">正在看我材料的插件</h3>
      <HelpText>你的内容采集进来之前、移到团队空间之前，先给打开的插件看一遍：不采集、打码、改谁能看到、贴标签。它们会看到原文；做过什么在“记录”里。</HelpText>
    </header>
    <Skeleton v-if="!list && !failed" class="set-pad" :rows="2" />
    <div v-else-if="failed" class="set-pad row wrap small"><span class="warn-text">没读到：{{ failed }}</span><button type="button" class="btn sm" @click="load">再试一次</button></div>
    <div v-for="f in list ?? []" :key="f.key" class="set-row">
      <div class="set-row-text">
        <div class="set-row-label">{{ f.label }}<span class="small muted">（{{ f.plugin }}）</span><span v-if="f.on && !f.running" class="badge warn">没有在运行</span></div>
        <div class="set-row-hint">看{{ f.says.kinds.join("、") }}，在{{ f.says.moments.join("、") }}；能{{ f.says.can.join("、") }}。{{ who(f) }}。</div>
        <UiCheckbox v-if="f.on && f.redacts" size="sm" class="small before" :model-value="f.mine?.before ?? false" :disabled="busy === f.key" @change="(v) => set(f, true, v)">存下来之前就处理，我自己那份也不留原文</UiCheckbox>
      </div>
      <div class="set-row-ctl"><UiCheckbox :model-value="f.on" switch size="sm" :disabled="busy === f.key || (f.on && !!f.owner?.force) || (!f.on && !f.running)" :aria-label="`我的内容经过${f.label}`" :title="f.owner?.force ? '主人设成了必须经过' : undefined" @change="(v) => set(f, v)" /></div>
    </div>
  </section>
</template>

<style scoped>
.set-row-label .badge { margin-left: 6px; }
.before { margin-top: 6px; }
</style>
