<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import type { PickRecord } from "../shared/pick";
import UiButton from "../shared/ui/UiButton.vue";
import UiTextarea from "../shared/ui/UiTextarea.vue";

// 「选择」页一条记下的内容展开后：截图、选择器和样式（键值两列）、间距、补充说明、来源，下面一排动作。
const props = defineProps<{ record: PickRecord; confirmRemove?: boolean }>();
const emit = defineEmits<{ saveNote: [note: string]; remove: []; cite: [] }>();

const imageUrl = ref("");
const note = ref(props.record.note);
const copied = ref("");

watch(
  () => props.record,
  (record) => {
    if (imageUrl.value) URL.revokeObjectURL(imageUrl.value);
    imageUrl.value = URL.createObjectURL(record.image);
    note.value = record.note;
  },
  { immediate: true }
);
onBeforeUnmount(() => URL.revokeObjectURL(imageUrl.value));

function saveNote(): void {
  if (note.value !== props.record.note) emit("saveNote", note.value);
}

async function copyImage(): Promise<void> {
  try {
    await navigator.clipboard.write([new ClipboardItem({ [props.record.image.type || "image/png"]: props.record.image })]);
    copied.value = "已复制图片";
  } catch {
    copied.value = "复制失败，可以下载后使用";
  }
  setTimeout(() => (copied.value = ""), 2000);
}

function download(): void {
  const link = document.createElement("a");
  link.href = imageUrl.value;
  link.download = `omem-选中-${props.record.seq}.png`;
  link.click();
}

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
</script>

<template>
  <div class="record-detail">
    <a class="record-image" :href="imageUrl" target="_blank" rel="noreferrer" title="在新标签页查看原图">
      <img :src="imageUrl" :alt="record.title" />
    </a>
    <p v-if="record.notice" class="record-notice">{{ record.notice }}</p>
    <section v-for="(element, index) in record.elements" :key="index" class="record-element">
      <dl class="record-kv">
        <dt>{{ index === 0 ? "选择器" : `次元素 ${index}` }}</dt>
        <dd>{{ element.selector }}</dd>
        <dt>大小</dt>
        <dd>{{ Math.round(element.rect.width) }} × {{ Math.round(element.rect.height) }}</dd>
        <template v-if="element.text">
          <dt>文字</dt>
          <dd class="is-text">「{{ element.text }}」</dd>
        </template>
        <template v-for="group in index === 0 ? element.styles : []" :key="group.title">
          <dt class="record-kv-group">{{ group.title }}</dt>
          <template v-for="item in group.items" :key="item.label">
            <dt>{{ item.label }}</dt>
            <dd><i v-if="item.color" class="swatch" :style="{ background: item.color }" />{{ item.value }}</dd>
          </template>
        </template>
      </dl>
    </section>
    <ul v-if="record.spacings.length" class="record-spacings">
      <li v-for="spacing in record.spacings" :key="spacing.to">
        到 <code>{{ record.elements[spacing.to]?.selector }}</code>
        <b>{{ spacing.label }}</b>
      </li>
    </ul>
    <UiTextarea v-model="note" :rows="2" class="record-note" placeholder="补充说明（会随记录一起导出）" aria-label="补充说明" @blur="saveNote" />
    <p class="record-source">
      <a :href="record.pageUrl" target="_blank" rel="noreferrer" :title="record.pageUrl">{{ record.pageTitle || host(record.pageUrl) }}</a>
      <span>{{ new Date(record.createdAt).toLocaleString() }}</span>
    </p>
    <div class="record-actions">
      <UiButton size="sm" @click="emit('cite')">引用到输入框</UiButton>
      <UiButton size="sm" icon="copy" @click="copyImage">复制图片</UiButton>
      <UiButton size="sm" icon="download" @click="download">下载</UiButton>
      <span class="ui-grow record-copied" role="status">{{ copied }}</span>
      <UiButton size="sm" :variant="props.confirmRemove ? 'danger-fill' : 'danger'" @click="emit('remove')">{{ props.confirmRemove ? "确认删除" : "删除" }}</UiButton>
    </div>
    <p v-if="props.confirmRemove" class="record-confirm">再点一次「确认删除」，删除后不能恢复。</p>
  </div>
</template>
