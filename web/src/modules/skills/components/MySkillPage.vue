<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { del, get, put } from "../../../api";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import { editableFile, mineEmpty, mineLead, referencePathError, type MySkill, type MySkillsAnswer } from "../lib/personal-skills";
import { toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import Markdown from "../../../ui/Markdown.vue";
import MoreMenu from "../../../ui/MoreMenu.vue";
import ShareSkillDialog from "../../share/components/ShareSkillDialog.vue";
import Skeleton from "../../../ui/Skeleton.vue";

/**
 * One of the reader's own skills (技能 → 我的, `GET/PUT/DELETE /api/my/skills/:name`): its description and
 * text, the files under `references/`, on / off, delete, and 提给团队. With no skill chosen it is the
 * segment's empty page; `creating` is a new one. Without 建自己的技能 (`answer.allowed` false) everything
 * is read only. What it changes is told to the list (`changed`); where to go next, by name (`open`).
 */
const props = defineProps<{ name: string | null; creating: boolean; answer: MySkillsAnswer | null; owner: boolean; ownerName: string; taken: string[] }>();
const emit = defineEmits<{ changed: []; open: [name: string | null, creating?: boolean]; dirty: [on: boolean] }>();

const allowed = computed(() => !!props.answer?.allowed);
const member = computed(() => !props.owner);
const row = computed(() => props.answer?.skills.find((s) => s.name === props.name) ?? null);

const skill = ref<MySkill | null>(null);
const loading = ref(false);
const error = ref("");
const form = ref({ name: "", description: "", body: "" });
/** The files changed or added in the page, by path, sent with the next save. */
const drafts = ref<Record<string, string>>({});
const openFile = ref<string | null>(null);
const fileText = ref<Record<string, string>>({});
const fileError = ref("");
const saving = ref(false);
const BODY = "## 什么时候用\n\n……\n\n## 步骤\n\n1. ……\n\n## 检查\n\n- ……";

const dirty = computed(() => {
  if (props.creating) return !!(form.value.name || form.value.description.trim() || form.value.body !== BODY || Object.keys(drafts.value).length);
  const s = skill.value;
  return !!s && (form.value.description !== s.description || form.value.body.trim() !== s.body.trim() || Object.keys(drafts.value).length > 0);
});
watch(dirty, (on) => emit("dirty", on));

let seq = 0;
async function load() {
  const mine = ++seq;
  error.value = ""; fileError.value = ""; drafts.value = {}; openFile.value = null; fileText.value = {};
  if (props.creating) {
    skill.value = null;
    form.value = { name: "", description: "", body: BODY };
    return;
  }
  skill.value = null;
  if (!props.name) return;
  loading.value = true;
  try {
    const s = await get<MySkill>(`/api/my/skills/${encodeURIComponent(props.name)}`);
    if (mine !== seq) return;
    skill.value = s;
    form.value = { name: s.name, description: s.description, body: s.body };
  } catch (e) {
    if (mine === seq) error.value = (e as Error).message;
  } finally {
    if (mine === seq) loading.value = false;
  }
}
watch(() => [props.name, props.creating], load, { immediate: true });

const files = computed(() => [...new Set([...(skill.value?.files ?? []), ...Object.keys(drafts.value)])].sort());
async function showFile(path: string) {
  if (openFile.value === path) return void (openFile.value = null);
  openFile.value = path; fileError.value = "";
  if (path in drafts.value || path in fileText.value || !editableFile(path) || !skill.value) return;
  const name = skill.value.name;
  try {
    const r = await get<{ raw: string }>(`/api/my/skills/${encodeURIComponent(name)}/file?path=${encodeURIComponent(path)}`);
    if (openFile.value === path && skill.value?.name === name) fileText.value = { ...fileText.value, [path]: r.raw };
  } catch (e) {
    if (openFile.value === path) fileError.value = (e as Error).message;
  }
}
const fileValue = (path: string) => drafts.value[path] ?? fileText.value[path] ?? "";
function editFile(path: string, text: string) {
  drafts.value = { ...drafts.value, [path]: text };
}
async function addFile() {
  const path = await promptDialog("加一个参考文件", { message: member.value ? "references/ 下的 Markdown，如 references/模板.md" : "技能里的相对路径，如 references/checklist.md", placeholder: "references/checklist.md", value: "references/" });
  if (path === null) return;
  const p = path.trim();
  const why = referencePathError(p, member.value) || (files.value.includes(p) ? "已经有这个文件" : "");
  if (why) return toast(why, "error");
  drafts.value = { ...drafts.value, [p]: "" };
  openFile.value = p;
}

async function save() {
  const f = form.value;
  const name = props.creating ? f.name.trim() : props.name!;
  if (props.creating && !/^[a-z0-9][a-z0-9-]{0,47}$/.test(name)) return toast("名字只能用小写字母、数字和连字符", "error");
  if (!f.description.trim()) return toast("写一句：做什么、什么时候用", "error");
  if (!f.body.trim()) return toast("正文不能空", "error");
  saving.value = true;
  try {
    await put(`/api/my/skills/${encodeURIComponent(name)}`, {
      description: f.description.trim(), body: f.body,
      status: props.creating ? "active" : skill.value?.status ?? "active",
      ...(Object.keys(drafts.value).length ? { files: drafts.value } : {}),
    });
    fileText.value = { ...fileText.value, ...drafts.value };
    drafts.value = {};
    toast(props.creating ? "已建好，只在为你跑的运行里用" : "已保存", "ok");
    emit("changed");
    if (props.creating) { emit("dirty", false); emit("open", name); }
    else await load();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    saving.value = false;
  }
}
async function setStatus(status: "active" | "draft") {
  if (!skill.value) return;
  if (dirty.value && !(await confirmDialog("有没保存的修改，放弃吗？", { okText: "放弃修改", danger: true }))) return;
  try {
    await put(`/api/my/skills/${encodeURIComponent(skill.value.name)}/status`, { status });
    toast(status === "draft" ? "已停用：运行里不再用它" : "已启用", "ok");
    emit("changed");
    await load();
  } catch (e) { toast((e as Error).message, "error"); }
}
async function remove() {
  const s = skill.value;
  if (!s || !(await confirmDialog(`删掉「${s.name}」？`, { message: "连同参考文件一起删掉，之后为你跑的运行不再用它。知识库的 Git 历史里还留着。", okText: "删除", danger: true }))) return;
  try {
    await del(`/api/my/skills/${encodeURIComponent(s.name)}`);
    emit("dirty", false);
    toast("已删除", "ok");
    emit("changed");
    emit("open", null);
  } catch (e) { toast((e as Error).message, "error"); }
}

const sharing = ref(false);
async function startShare() {
  if (dirty.value) return toast("先保存修改，再提给团队", "error");
  sharing.value = true;
}
function shared(r: { applied: boolean }) {
  sharing.value = false;
  emit("changed");
  // Taken in at once: the person's own copy is gone.
  if (r.applied) emit("open", null);
}
const bodyKb = computed(() => Math.ceil(new TextEncoder().encode(form.value.body).length / 102.4) / 10);
const limitKb = computed(() => (props.answer?.limits.bodyBytes ?? 20480) / 1024);
const emptyText = computed(() => mineEmpty(allowed.value, props.ownerName));
</script>

<template>
  <!-- nothing chosen: what this segment is -->
  <div v-if="!creating && !name" class="empty">
    <Icon name="layers" :size="34" />
    <h3>{{ answer && !answer.skills.length ? emptyText.title : "我的技能" }}</h3>
    <p>{{ mineLead(owner, ownerName) }}</p>
    <p v-if="answer && !answer.skills.length" class="muted small">{{ emptyText.text }}</p>
    <button v-if="allowed" class="btn" @click="emit('open', null, true)"><Icon name="plus" :size="14" />新建我的技能</button>
  </div>
  <div v-else-if="loading" class="pad"><Skeleton variant="lines" :rows="12" /></div>
  <div v-else-if="error" class="empty"><p class="muted">{{ error }}</p><button class="btn ghost sm" @click="emit('open', null)">回到我的技能</button></div>

  <div v-else class="page">
    <header class="dh row">
      <h2 v-if="creating">新建我的技能</h2>
      <h2 v-else class="mono">{{ name }}</h2>
      <span class="badge">个人</span>
      <span v-if="skill?.status === 'draft'" class="badge">已停用</span>
      <span v-if="skill?.shadowed" class="badge warn" title="团队里有同名的技能，运行时用团队的">被团队同名技能盖住</span>
      <span class="spacer" />
      <template v-if="allowed && skill">
        <button v-if="skill.status === 'draft'" class="btn sm" @click="setStatus('active')"><Icon name="check" :size="14" />启用</button>
        <button v-else class="btn ghost sm" title="停用后为你跑的运行不再用它，随时可以再启用" @click="setStatus('draft')">停用</button>
        <button class="btn ghost sm" @click="startShare">提给团队</button>
      </template>
      <button v-if="allowed" class="btn sm primary" :disabled="saving || !dirty" @click="save">{{ creating ? "建好" : "保存" }}</button>
      <MoreMenu v-if="allowed && skill" v-slot="{ pick }">
        <button role="menuitem" type="button" class="danger" @click="pick(remove)">删除这个技能</button>
      </MoreMenu>
    </header>
    <p v-if="skill?.shadowed" class="note warn-note small">团队里后来有了同名的技能，运行时用团队的，你的这份不会被读到。想留着就新建一个换个名字，再删掉这个。</p>
    <p v-if="!allowed" class="note small muted">还没有开通“建自己的技能”，这里只能看。要改找{{ ownerName }}在 设置 → 成员 → 成员的助手 里打开。</p>

    <div class="form">
      <label v-if="creating" class="field">
        <span>名字</span>
        <input v-model.trim="form.name" class="input mono" placeholder="如 weekly-report" maxlength="48" autofocus />
        <small class="muted">小写字母、数字和连字符；不能和团队技能同名</small>
      </label>
      <label class="field">
        <span>说明</span>
        <input v-model="form.description" class="input" placeholder="做什么、什么时候用（助手按这句挑技能）" :readonly="!allowed" />
      </label>
      <div class="field">
        <span class="row"><span class="grow">正文</span><small v-if="member && allowed" class="muted" :class="{ over: bodyKb > limitKb }">{{ bodyKb }} / {{ limitKb }} KB</small></span>
        <textarea v-if="allowed" v-model="form.body" class="editor mono" spellcheck="false" aria-label="技能正文" />
        <div v-else class="card pad doc"><Markdown :source="form.body" compact /></div>
      </div>
    </div>

    <section class="refs">
      <div class="row">
        <h3 class="grow">参考资料</h3>
        <button v-if="allowed" class="btn ghost sm" @click="addFile"><Icon name="plus" :size="14" />加文件</button>
      </div>
      <p v-if="!files.length" class="muted small">{{ member ? "可以放模板、清单、字段说明这类 Markdown（references/ 下），正文里写什么时候读它。" : "还没有附带文件。" }}</p>
      <div v-for="p in files" :key="p" class="ref">
        <button type="button" class="ref-row" :aria-expanded="openFile === p" @click="showFile(p)">
          <Icon :name="openFile === p ? 'down' : 'right'" :size="13" />
          <span class="mono ellipsis" :title="p">{{ p }}</span>
          <span v-if="p in drafts" class="badge accent">没保存</span>
        </button>
        <div v-if="openFile === p" class="ref-body">
          <p v-if="!editableFile(p)" class="muted small">这一版只在网页上看和改文本文件。</p>
          <p v-else-if="fileError" class="muted small">{{ fileError }}</p>
          <textarea v-else-if="allowed" class="editor mono short" spellcheck="false" :aria-label="`文件 ${p}`" :value="fileValue(p)" @input="editFile(p, ($event.target as HTMLTextAreaElement).value)" />
          <pre v-else class="raw">{{ fileValue(p) }}</pre>
        </div>
      </div>
    </section>

    <ShareSkillDialog v-if="sharing && skill" :skill="skill" :taken="taken" @close="sharing = false" @done="shared" />
  </div>
</template>

<style scoped>
.page { max-width: 920px; padding: 16px 24px 40px; display: grid; gap: 14px; min-width: 0; }
.pad { padding: 16px 24px; }
.dh { flex-wrap: wrap; gap: 8px; }
.dh h2 { margin: 0; font-size: 18px; overflow-wrap: anywhere; min-width: 0; }
.note { margin: -4px 0 0; overflow-wrap: anywhere; }
.warn-note { color: var(--warn); background: var(--warn-soft); padding: 8px 12px; border-radius: 8px; }
.form { display: grid; gap: 12px; }
.field { display: grid; gap: 4px; min-width: 0; }
.field > span { font-size: 12px; color: var(--ink-2); }
.over { color: var(--danger); }
.editor { width: 100%; min-height: 340px; resize: vertical; border: 1px solid var(--line); border-radius: 8px; padding: 12px; font-size: 13px; line-height: 1.6; background: var(--panel, var(--bg)); color: var(--ink); }
.editor.short { min-height: 200px; }
.doc { max-height: 520px; overflow: auto; }
.refs { display: grid; gap: 6px; border-top: 1px solid var(--line); padding-top: 14px; min-width: 0; }
.refs h3 { margin: 0; font-size: 14px; }
.refs p { margin: 0; }
.ref { min-width: 0; }
.ref-row { display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0; border: 0; background: none; padding: 6px 4px; border-radius: 6px; color: var(--ink); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.ref-row:hover { background: var(--hover); }
.ref-row .ellipsis { min-width: 0; }
.ref-body { padding: 4px 0 10px 23px; min-width: 0; }
.raw { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; background: var(--sunken); padding: 10px 12px; border-radius: 8px; max-height: 360px; overflow-y: auto; }
.grow { flex: 1; min-width: 0; }
.empty { max-width: 560px; margin: 60px auto; text-align: center; color: var(--ink-2); padding: 0 16px; }
@media (max-width: 760px) { .page { padding: 12px 16px 32px; } }
</style>
