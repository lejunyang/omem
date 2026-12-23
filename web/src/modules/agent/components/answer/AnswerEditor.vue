<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { del, get, put } from "../../../../api";
import { confirmDialog } from "../../../../lib/dialog";
import { fmtTime, toast } from "../../../../store";
import { settingsArea } from "../../../../lib/caps";
import Icon from "../../../../ui/Icon.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";
import { formProblem, ORIGIN_NAME, toForm, toInput, type AnswerFile, type AnswerKind, type AnswerLists } from "../../lib/answers";
import { MODES } from "../../lib/answer-check";
import AnswerChecks from "./AnswerChecks.vue";
import AnswerExamples from "./AnswerExamples.vue";
import AnswerTry from "./AnswerTry.vue";
import WordTags from "../../../../ui/WordTags.vue";

/**
 * 一份“给谁看”或“消息模板”：字段用控件，正文上方把里面的改写前后摆出来。内置的改了就存进知识库，
 * “恢复默认”把那份拿掉；自己加的才有“删除”。`file` 为空就是新建一份。中间一段是发出前查什么
 * （docs/v2/kernel/output-check.md），“试一试”按还没存的内容查一遍。
 */
const props = defineProps<{ kind: AnswerKind; file: AnswerFile | null; lists: AnswerLists }>();
const emit = defineEmits<{ saved: [id: string]; removed: [restored: boolean]; dirty: [on: boolean] }>();

// 从“文档模板”下拉点进来新建的，先按写文档的。
const preset = useRoute().query.for === "document" ? { for: "document" as const } : {};
const loaded = () => ({ ...toForm(props.kind, props.file), ...(props.file ? {} : preset) });
const form = ref(loaded());
const dirty = computed(() => JSON.stringify(form.value) !== JSON.stringify(loaded()));
watch(dirty, (on) => emit("dirty", on));
const saving = ref(false);
const rows = computed(() => (props.kind === "audiences" ? props.lists.audiences : props.lists.templates));
const at = computed(() => `/api/answers/${props.kind}/${encodeURIComponent(props.file?.id ?? form.value.id)}`);

/** 存过或恢复过：页面换成服务端给回来的那份，开着的历史重新取。 */
function settle(file: AnswerFile | null) {
  if (file) form.value = toForm(props.kind, file);
  if (history.value) void loadHistory();
  emit("dirty", false);
}
async function save() {
  const problem = formProblem(props.kind, form.value, props.file ? null : rows.value.map((x) => x.id));
  if (problem) return toast(problem, "error");
  saving.value = true;
  try {
    const saved = await put<AnswerFile>(at.value, toInput(props.kind, form.value));
    toast(props.file ? "已保存，下一次回答就按新的写" : `已创建“${saved.name}”`, "ok");
    settle(saved);
    emit("saved", saved.id);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    saving.value = false;
  }
}
async function remove() {
  const file = props.file!, edited = file.origin === "edited";
  const after = edited ? "你改的内容拿掉，用回 omem 自带的那一份。"
    : props.kind === "templates" ? (form.value.for === "document" ? "规则、关注和档案里选了它的，之后按没选算。" : "规则、关注和档案里选了它的，之后按默认的写。")
    : file.id === props.lists.defaultAudience ? "它现在是认不出角色时用的那一种，删掉后记得换一种。选了它的人和群，之后按画像和默认来定。"
    : "选了它的人和群，之后按画像和默认来定。";
  if (!(await confirmDialog(edited ? `把“${file.name}”恢复成默认的？` : `删除“${file.name}”？`, { message: `${after}知识库的 Git 历史里还能找回。`, okText: edited ? "恢复默认" : "删除", danger: true }))) return;
  try {
    const { restored } = await del<{ restored: AnswerFile | null }>(at.value);
    toast(restored ? "已恢复默认" : "已删除", "ok");
    settle(restored);
    emit("removed", !!restored);
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

// ---- 群里有几种人时谁排前面：数字是给他们排队用的，所以把现在的顺序写出来 ----
const order = computed(() => {
  const others = props.lists.audiences.filter((a) => a.id !== props.file?.id).map((a) => ({ name: a.name, plain: a.plain }));
  const me = { name: form.value.name.trim() || "这一种", plain: Number(form.value.plain) };
  return [...others, me].sort((a, b) => a.plain - b.plain).map((a) => `${a.name} ${a.plain}`).join("、");
});

// ---- 发出前检查 ----
const title = computed(() => (props.kind === "audiences" ? "给谁看" : form.value.for === "document" ? "文档模板" : "消息模板"));
const mode = computed(() => MODES.find((m) => m.value === form.value.check)!);

// ---- 历史 ----
type Commit = { hash: string; at: string; message: string };
const history = ref<Commit[] | null>(null);
async function loadHistory() {
  try { history.value = (await get<{ history: Commit[] }>(`${at.value}/history`)).history; }
  catch (e) { toast((e as Error).message, "error"); }
}
/** 提交说明是宿主写的几种固定说法（answer/files.ts），别的（手改的、场景包带来的）照原样。 */
const did = (message: string) => {
  const [, what] = /^user: (create|update|delete) answer /.exec(message) ?? [];
  return what === "create" ? (props.file?.origin === "own" ? "新建" : "改了内置的") : what === "update" ? "又改了一次" : what === "delete" ? "恢复默认" : message;
};
</script>

<template>
  <div class="page">
    <header class="dh row">
      <h2>{{ file ? file.name : kind === "audiences" ? "新建一种“给谁看”" : `新建${title}` }}</h2>
      <span v-if="file" class="badge" :class="{ accent: file.origin === 'edited' }">{{ ORIGIN_NAME[file.origin] }}</span>
      <span class="spacer" />
      <button v-if="file?.origin === 'edited'" type="button" class="btn ghost sm" @click="remove">恢复默认</button>
      <button v-else-if="file?.origin === 'own'" type="button" class="btn ghost sm danger" @click="remove"><Icon name="trash" :size="14" />删除</button>
      <button type="button" class="btn sm primary" :disabled="saving || (!!file && !dirty)" @click="save">{{ file ? "保存" : "创建" }}</button>
    </header>

    <div class="form">
      <div class="two">
        <label class="field"><span>名字</span><input v-model="form.name" class="input" maxlength="20" :placeholder="kind === 'audiences' ? '如 财务' : '如 周报'" :autofocus="!file" /></label>
        <label v-if="!file" class="field">
          <span>英文名</span>
          <input v-model.trim="form.id" class="input mono" maxlength="48" :placeholder="kind === 'audiences' ? '如 finance' : '如 weekly-report'" />
          <span class="hint">小写字母、数字和连字符。规则和档案靠它找到这一份，建好后不能改。</span>
        </label>
      </div>
      <label class="field">
        <span>说明</span>
        <input v-model="form.description" class="input" maxlength="200" :placeholder="kind === 'audiences' ? '这种人关心什么' : '什么时候用这一份'" />
      </label>

      <template v-if="kind === 'audiences'">
        <div class="field">
          <span>角色里带这些词的人</span>
          <WordTags v-model="form.roles" label="加一个角色词" placeholder="加一个词，回车" :max="30" :max-length="20" />
          <span class="hint">对的是共享画像里写的角色。一个人带了几种词，先出现的算数。</span>
        </div>
        <div class="field">
          <label for="answer-plain" class="lb">懂多少技术</label>
          <input id="answer-plain" v-model.number="form.plain" class="input set-num" type="number" inputmode="numeric" min="0" max="9" />
          <span class="hint">0–9，越小越不懂。主动发到群里的消息，开头写给数字最小的那种人，别人要的细节各折叠成一段。现在的顺序：{{ order }}。</span>
        </div>
      </template>
      <template v-else>
        <div class="field">
          <span>用在哪</span>
          <UiSegmented v-model="form.for" :options="[{ value: 'message', label: '回答和消息' }, { value: 'document', label: '写文档' }]" aria-label="用在哪" />
        </div>
        <label class="field">
          <span>第一句写什么</span>
          <input v-model="form.first" class="input" maxlength="200" placeholder="如 谁受影响、现在好了没有、要不要人处理" />
        </label>
        <div class="field">
          <span>折叠起来的内容</span>
          <WordTags v-model="form.fold" label="加一项要折叠的内容" placeholder="加一项，回车" :max="12" :max-length="60" />
          <span class="hint">要接着查的人点开才看，别人不用读。</span>
        </div>
        <div class="field">
          <span>最多写多少字</span>
          <div class="limits small">
            <label class="row">第一句<input v-model.number="form.firstMax" class="input set-num" type="number" inputmode="numeric" min="10" max="5000" placeholder="不限" />字</label>
            <label class="row">整条<input v-model.number="form.bodyMax" class="input set-num" type="number" inputmode="numeric" min="10" max="5000" placeholder="不限" />字</label>
          </div>
        </div>
      </template>

      <section class="before" aria-labelledby="answer-before">
        <h3 id="answer-before">发出前检查</h3>
        <div v-if="kind === 'audiences'" class="field">
          <UiCheckbox v-model="form.plainFirst" switch>第一句不能带代码名</UiCheckbox>
          <span class="hint">接口名、错误码、文件路径、驼峰写法都算，中文名和单号不算。</span>
        </div>
        <div v-else class="field">
          <span>不能出现的话</span>
          <WordTags v-model="form.avoid" label="加一句不能出现的话" placeholder="加一句，回车" :max="20" :max-length="40" />
          <span class="hint">一个字不差地出现了就算没过。</span>
        </div>
        <div class="field">
          <span>{{ kind === "audiences" ? "写给这种人的都要答的问题" : "要答的问题" }}</span>
          <AnswerChecks v-model="form.checks" />
        </div>
        <div v-if="kind === 'templates'" class="field">
          <span>没过怎么办</span>
          <UiSegmented v-model="form.check" :options="MODES.map(({ value, label, hint }) => ({ value, label, title: hint }))" aria-label="没过怎么办" />
          <span class="hint">{{ mode.hint }}<template v-if="settingsArea('assistant', 'view')"> 某一种途径要单独定，去<router-link to="/settings?card=output-check">设置</router-link>。</template></span>
        </div>
        <p v-else class="hint">查不查、没过怎么办，看这一次用的是哪份模板。</p>
        <AnswerTry :kind="kind" :form="form" />
      </section>

      <section class="field" aria-label="改写前后">
        <span>改写前后</span>
        <AnswerExamples :body="form.body" />
      </section>
      <label class="field">
        <span class="row"><span class="grow">正文</span><small class="muted" :class="{ over: form.body.length > 6000 }">{{ form.body.length }} / 6000 字</small></span>
        <textarea v-model="form.body" class="editor" spellcheck="false" :aria-label="`${title}的正文`" />
        <span class="hint">怎么写、不写什么，再加两三组改写前后。每次回答都会带上，写短一点。</span>
      </label>
    </div>

    <details v-if="file" class="history" @toggle="history || loadHistory()">
      <summary class="small">历史</summary>
      <p v-if="history && !history.length" class="muted small">还没有改过。</p>
      <ul v-else-if="history" class="small">
        <li v-for="h in history" :key="h.hash"><span class="muted">{{ fmtTime(h.at) }}</span>{{ did(h.message) }}</li>
      </ul>
    </details>
  </div>
</template>

<style scoped src="../../styles/agents.css"></style>
<style scoped>
.form {
  gap: 16px;
}
.field {
  gap: 6px;
}
.field > .hint {
  padding: 0;
  font-size: 12px;
  color: var(--muted);
}
.lb {
  font-size: 12px;
  color: var(--ink-2);
}
.two {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr));
  align-items: start;
  gap: 16px;
}
.limits {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 24px;
}
.limits .row {
  gap: 6px;
}
.before {
  display: grid;
  gap: 16px;
  padding: 18px 0;
  border-block: 1px solid var(--line);
  min-width: 0;
}
.before h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
}
.before p.hint {
  margin: 0;
  padding: 0;
  font-size: 12px;
  color: var(--muted);
}
.field > .ui-seg {
  justify-self: start;
}
.over {
  color: var(--danger);
}
.history {
  border-top: 1px solid var(--line);
  padding-top: 12px;
}
.history summary {
  cursor: pointer;
  color: var(--ink-2);
}
.history p,
.history ul {
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
}
.history li {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 12px;
  padding: 3px 0;
}
</style>
