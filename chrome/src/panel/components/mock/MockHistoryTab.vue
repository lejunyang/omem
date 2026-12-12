<script setup lang="ts">
import { ref, watch } from "vue";
import type { MockRevision } from "../../../shared/mock/mock-sync-types";
import { confirmDialog } from "../../../shared/ui/dialog";
import UiButton from "../../../shared/ui/controls/UiButton.vue";
import UiEmpty from "../../../shared/ui/feedback/UiEmpty.vue";
import UiSkeleton from "../../../shared/ui/feedback/UiSkeleton.vue";
import { type MockEditor, NEW_SET } from "../../use-mock-editor";

// 「历史」页签：版本倒序，谁改的、什么时候、说明；“回到这一版”把那一版的内容另存成新版本（omem 留最近 50 版，本地集也是）。
// 有没保存的改动时先问：回退会以 omem 上的最新版为底，草稿里的改动丢掉。

const props = defineProps<{ editor: MockEditor }>();
const { editor } = props;
const rows = ref<MockRevision[]>([]);
const loading = ref(false);
const error = ref("");

async function load(): Promise<void> {
  loading.value = true;
  error.value = "";
  try {
    rows.value = await editor.revisions();
  } catch (failure) {
    error.value = (failure as Error).message;
  } finally {
    loading.value = false;
  }
}
watch(() => [editor.selectedId.value, editor.base.value?.revision] as const, () => void load(), { immediate: true });

function when(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : date.toLocaleString();
}

async function revert(row: MockRevision): Promise<void> {
  const ok = await confirmDialog(`回到第 ${row.revision} 版？`, {
    message: editor.dirty.value
      ? `现在有 ${editor.dirty.value} 处没保存的改动，回退会丢掉它们。第 ${row.revision} 版的内容另存成新版本，之后的版本都还在历史里。`
      : `第 ${row.revision} 版的内容另存成新版本，之后的版本都还在历史里。`,
    okText: "回到这一版"
  });
  if (!ok) return;
  await editor.revert(row.revision);
  await load();
}
</script>

<template>
  <div class="mke-history" data-testid="mock-history">
    <UiEmpty v-if="editor.selectedId.value === NEW_SET" icon="clock" title="还没存过">存下第一版以后，这里列出每一版。</UiEmpty>
    <UiSkeleton v-else-if="loading && !rows.length" kind="row" :count="4" label="正在读历史" />
    <p v-else-if="error" class="mke-hint is-warn">{{ error }}</p>
    <ol v-else class="mke-revs">
      <li v-for="row in rows" :key="row.revision" :data-testid="`mock-revision-${row.revision}`">
        <b>v{{ row.revision }}</b>
        <span class="mke-rev-main">
          <span class="ui-ellipsis">{{ row.note || "（没写说明）" }}</span>
          <small class="ui-ellipsis">{{ row.updatedBy === "local" ? "这台浏览器" : row.updatedBy }} · {{ when(row.updatedAt) }}</small>
        </span>
        <span v-if="row.revision === editor.base.value?.revision" class="ui-muted">现在的</span>
        <UiButton v-else size="sm" data-testid="mock-revision-revert" @click="revert(row)">回到这一版</UiButton>
      </li>
    </ol>
  </div>
</template>
