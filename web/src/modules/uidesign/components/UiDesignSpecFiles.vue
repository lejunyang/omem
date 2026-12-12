<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { del, put } from "../../../api";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import { specFileName, specFileOrder, type SpecFault } from "../lib/uidesign";
import { toast } from "../../../store";
import Icon from "../../../components/Icon.vue";

/**
 * A spec's own files, one editing area each (docs/v2/ui-design.md §4.1). Saving sends the file; the
 * server reads this spec and every spec extending it with the new content first, and a file that would
 * not read is refused with the file and field — said under that file. Whoever may not edit reads them.
 */
const props = defineProps<{ spec: string; files: Record<string, string>; fault: SpecFault | null; editor: boolean }>();
const emit = defineEmits<{ saved: [] }>();
const drafts = ref<Record<string, string>>({});
const added = ref<string[]>([]);
const open = ref<string | null>(null);
const errors = ref<Record<string, string>>({});

const names = computed(() => specFileOrder([...new Set([...Object.keys(props.files), ...added.value])]));
watch(() => props.files, (f) => {
  // A saved file shows what the server has now; one still being edited keeps its text.
  for (const k of Object.keys(drafts.value)) if (drafts.value[k] === f[k]) delete drafts.value[k];
  added.value = added.value.filter((n) => !(n in f));
}, { immediate: true });
// The file the spec fails on opens first.
watch(() => props.fault?.file, (file) => { if (file && file in props.files && !open.value) open.value = file; }, { immediate: true });

const text = (n: string) => drafts.value[n] ?? props.files[n] ?? "";
const dirty = (n: string) => n in drafts.value && drafts.value[n] !== (props.files[n] ?? "");
const faultOn = (n: string) => (props.fault && props.fault.file === n && (!props.fault.spec || props.fault.spec === props.spec) ? props.fault : null);

async function save(n: string) {
  try {
    await put(`/api/uidesign/specs/${encodeURIComponent(props.spec)}/files/${n}`, { content: text(n) });
    delete errors.value[n];
    toast(`已保存 ${n}`, "ok");
    emit("saved");
  } catch (e) {
    errors.value = { ...errors.value, [n]: (e as Error).message };
  }
}
async function remove(n: string) {
  if (!(n in props.files)) {
    added.value = added.value.filter((x) => x !== n);
    delete drafts.value[n];
    return;
  }
  const ok = await confirmDialog(`删除 ${n}？`, { message: "删除会提交进知识库的 Git 记录，之后可以从历史里找回。继承这份规范的规范会按删除后的内容重新读一遍，读不了的话不删。", okText: "删除", danger: true });
  if (!ok) return;
  try {
    await del(`/api/uidesign/specs/${encodeURIComponent(props.spec)}/files/${n}`);
    toast(`已删除 ${n}`, "ok");
    if (open.value === n) open.value = null;
    emit("saved");
  } catch (e) {
    errors.value = { ...errors.value, [n]: (e as Error).message };
  }
}
async function addFile() {
  const raw = await promptDialog("加一个文件", { message: "页面模式写成 patterns/<id>.md（id 用小写字母、数字和 -），样板写成 patterns/samples/<名>.json；也可以是 tokens.json、components.yaml、rules.yaml、README.md。", placeholder: "patterns/refund-dialog.md", okText: "加上" });
  if (raw === null) return;
  const n = specFileName(raw);
  if (!n) return toast("规范里没有这种文件：看看弹窗里写的几种", "error");
  if (!names.value.includes(n)) added.value = [...added.value, n];
  if (!(n in drafts.value)) drafts.value[n] = n.endsWith(".md") && n.startsWith("patterns/") ? `---\ntitle: \nwhen: \nstates: []\n---\n\n` : "";
  open.value = n;
}
const revert = (n: string) => { delete drafts.value[n]; };
const rows = (n: string) => Math.min(28, Math.max(8, text(n).split("\n").length + 1));
</script>

<template>
  <section class="ud-files">
    <div class="row">
      <span class="small muted">{{ editor ? "改完一个文件就保存一个；保存时会检查这份规范和继承它的规范都还能读。" : "原文件只读：要改请找有“改设计规范”权限的人，或让助手提议。" }}</span>
      <span class="spacer" />
      <button v-if="editor" class="btn sm" @click="addFile"><Icon name="plus" :size="14" />加文件</button>
    </div>
    <p v-if="!names.length" class="muted small">这份规范还没有文件。</p>
    <div v-for="n in names" :key="n" class="ud-file" :class="{ bad: faultOn(n) || errors[n] }">
      <button type="button" class="ud-file-head" :aria-expanded="open === n" @click="open = open === n ? null : n">
        <Icon name="right" :size="12" class="chev" :class="{ on: open === n }" />
        <code class="ellipsis" :title="n">{{ n }}</code>
        <span v-if="!(n in files)" class="badge accent">新文件</span>
        <span v-else-if="dirty(n)" class="badge warn">没保存</span>
        <span v-if="faultOn(n)" class="badge danger">读不了</span>
      </button>
      <p v-if="faultOn(n)" class="small ud-err" role="alert">{{ faultOn(n)!.field ? `${faultOn(n)!.field}：` : "" }}{{ faultOn(n)!.message }}</p>
      <template v-if="open === n">
        <textarea v-if="editor" :value="text(n)" class="textarea mono ud-edit" :rows="rows(n)" spellcheck="false" :aria-label="`编辑 ${n}`" @input="drafts[n] = ($event.target as HTMLTextAreaElement).value" />
        <pre v-else class="ud-raw">{{ text(n) }}</pre>
        <p v-if="errors[n]" class="small ud-err" role="alert">{{ errors[n] }}</p>
        <div v-if="editor" class="row">
          <button class="btn ghost sm danger" @click="remove(n)">{{ n in files ? "删除文件" : "不加了" }}</button>
          <span class="spacer" />
          <button v-if="dirty(n) && n in files" class="btn ghost sm" @click="revert(n)">还原</button>
          <button class="btn primary sm" :disabled="!dirty(n) && n in files" @click="save(n)">保存</button>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
.ud-files {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.ud-file {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel);
  display: grid;
  gap: 8px;
  padding: 0 0 0;
  min-width: 0;
}
.ud-file.bad {
  border-color: var(--danger);
}
.ud-file > :not(.ud-file-head) {
  margin: 0 12px;
}
.ud-file > :last-child:not(.ud-file-head) {
  margin-bottom: 12px;
}
.ud-file-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
  text-align: left;
  min-width: 0;
}
.ud-file-head code {
  min-width: 0;
}
.chev {
  transition: transform 0.15s;
}
.chev.on {
  transform: rotate(90deg);
}
.ud-edit {
  width: auto;
  font-size: 12.5px;
  line-height: 1.6;
}
.ud-raw {
  font-family: var(--mono);
  font-size: 12.5px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--sunken);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  max-height: 60vh;
  overflow: auto;
}
.ud-err {
  color: var(--danger);
}
</style>
