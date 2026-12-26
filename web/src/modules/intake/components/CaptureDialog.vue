<script setup lang="ts">
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { computed, nextTick, ref, watch } from "vue";
import { api, ApiError, post } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { state, toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";

const text = ref("");
const title = ref("");
const space = ref(state.space);
const ingest = ref(true);
const busy = ref(false);
const files = ref<File[]>([]);
const dragging = ref(false);
const area = ref<HTMLTextAreaElement>();
const isUrl = computed(() => /^https?:\/\/\S+$/.test(text.value.trim()));
const canSave = computed(() => !busy.value && (!!text.value.trim() || files.value.length > 0));

watch(
  () => state.capture,
  async (open) => {
    if (open) {
      if (!busy.value) space.value = state.space;
      await nextTick();
      area.value?.focus();
    }
  },
);

function onDrop(e: DragEvent) {
  dragging.value = false;
  if (busy.value) return;
  files.value.push(...Array.from(e.dataTransfer?.files ?? []));
}
function onPick(e: Event) {
  if (busy.value) return;
  files.value.push(...Array.from((e.target as HTMLInputElement).files ?? []));
}

type Uploaded = { name: string; error?: string; held?: boolean };
const upload = async (list: File[], unseen = false) => {
  const form = new FormData();
  for (const f of list) form.append("file", f, f.name);
  return (await api<{ results: Uploaded[] }>(`/api/sources/upload?space=${space.value}${unseen ? "&unseen=1" : ""}`, { method: "POST", body: form })).results;
};
/** 处理插件没有响应：等一会儿再存，还是先存成只有自己能看、等它恢复了再放过去。 */
const keepUnseen = (why: string) => confirmDialog("处理插件没有响应", {
  message: `${why}。\n\n点“取消”就先不存，过一会儿再试；也可以先存成“仅私下”：放在你的个人空间，只有你能看，插件恢复后看过再放到你选的空间。`, okText: "先存成仅私下",
});
async function add(path: string, body: Record<string, unknown>) {
  try {
    await post(path, body);
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 503 || !(await keepUnseen(e.message))) throw e;
    await post(path, { ...body, unseen: true });
  }
}

async function save() {
  if (!canSave.value) return;
  busy.value = true;
  try {
    if (files.value.length) {
      const first = await upload(files.value), held = first.filter((x) => x.held);
      const again = held.length && (await keepUnseen(held[0].error!)) ? await upload(files.value.filter((f) => held.some((h) => h.name === f.name)), true) : held;
      const r = { results: [...first.filter((x) => !x.held), ...again] };
      const failed = r.results.filter((x) => x.error);
      toast(failed.length ? `${r.results.length - failed.length} 个文件已保存，${failed.length} 个失败：${failed[0].error}` : `已保存 ${r.results.length} 个文件`, failed.length ? "error" : "ok");
    }
    if (text.value.trim()) {
      if (isUrl.value) await add("/api/sources/url", { space: space.value, url: text.value.trim(), ingest: ingest.value });
      else await add("/api/sources/text", { space: space.value, title: title.value || undefined, text: text.value, ingest: ingest.value });
      toast(ingest.value ? "已保存，助理正在整理" : "已保存", "ok");
    }
    text.value = title.value = "";
    files.value = [];
    state.capture = false;
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    state.capture = false;
  } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    void save();
  }
}
</script>

<template>
  <div v-if="state.capture" class="overlay" @mousedown.self="state.capture = false" @keydown="onKey">
    <div class="dialog" role="dialog" aria-labelledby="cap-title" :aria-busy="busy" :class="{ dragging }" @dragover.prevent="dragging = !busy" @dragleave="dragging = false" @drop.prevent="onDrop">
      <header class="row">
        <h2 id="cap-title">保存材料</h2>
        <span class="spacer" />
        <button class="btn ghost sm icon" title="关闭" @click="state.capture = false"><Icon name="x" /></button>
      </header>
      <input v-if="!isUrl" v-model="title" class="input" :readonly="busy" placeholder="标题（可选）" />
      <textarea ref="area" v-model="text" class="textarea" :readonly="busy" rows="8" placeholder="粘贴笔记、聊天记录、约定，或一个网址 / 飞书文档链接。也可以把文件拖进来。" />
      <div v-if="files.length" class="files">
        <span v-for="(f, i) in files" :key="i" class="badge">{{ f.name }} <button class="x" :disabled="busy" @click="files.splice(i, 1)">×</button></span>
      </div>
      <div class="row wrap">
        <label class="btn sm"><Icon name="upload" :size="15" />选择文件<input type="file" multiple hidden :disabled="busy" @change="onPick" /></label>
        <UiSelect v-model="space" size="sm" width="160px" aria-label="保存到空间" :disabled="busy" :options="state.spaces.map((s) => ({ value: s.id, label: s.name }))" />
        <UiCheckbox v-model="ingest" size="sm" class="small" :disabled="busy">让助理整理（更新记忆与事项）</UiCheckbox>
        <span class="spacer" />
        <button class="btn primary" :disabled="!canSave" @click="save">{{ busy ? "保存中…" : "保存" }} <kbd>Ctrl ↵</kbd></button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: rgba(10, 12, 16, 0.35);
  z-index: 60;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 10vh;
}
.dialog {
  width: min(640px, calc(100vw - 24px));
  background: var(--panel);
  border-radius: 14px;
  box-shadow: var(--shadow-lg);
  border: 1px solid var(--line);
  padding: 16px 18px;
  display: grid;
  gap: 12px;
}
.dialog.dragging {
  outline: 2px dashed var(--accent);
}
h2 {
  font-size: 16px;
}
.files {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.x {
  border: 0;
  background: none;
  cursor: pointer;
  color: var(--muted);
}
.btn kbd {
  border-color: rgba(255, 255, 255, 0.3);
  color: inherit;
  opacity: 0.7;
}
</style>
