<script setup lang="ts">
import { ref } from "vue";
import Markdown from "../../../ui/Markdown.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";

defineProps<{ space: string; slug: string }>();
const body = defineModel<string>({ required: true });
const mode = ref("edit");
const modes = [{ value: "edit", label: "编辑" }, { value: "preview", label: "预览" }];
</script>

<template>
  <div class="row tools">
    <UiSegmented v-model="mode" :options="modes" size="sm" aria-label="正文显示方式" />
    <span class="muted small">同目录写 [标题](./指南.md)，跨空间粘贴 omem:// 链接。切到预览可打开引用。</span>
  </div>
  <textarea v-show="mode === 'edit'" v-model="body" aria-label="页面正文" class="textarea body-input" spellcheck="false" />
  <template v-if="mode === 'preview'">
    <Markdown v-if="body.trim()" :source="body" :space="space" :wiki-slug="slug" :holder="`page:${space}/${slug}`" preview />
    <p v-else class="muted">正文还是空的。</p>
  </template>
</template>

<style scoped>
.tools {
  flex-wrap: wrap;
}
.body-input {
  min-height: 60vh;
  font-family: var(--mono);
  font-size: 13px;
}
</style>
