<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from "vue-router";
import { get, put } from "../../../../api";
import { settingsArea } from "../../../../lib/caps";
import { confirmDialog } from "../../../../lib/dialog";
import { toast } from "../../../../store";
import Icon from "../../../../ui/Icon.vue";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { answerLists } from "../../lib/answer-lists";
import { type AnswerFile, type AnswerKind, type AnswerLists, type Template } from "../../lib/answers";
import { MODES } from "../../lib/answer-check";
import AnswerEditor from "./AnswerEditor.vue";
import ChartLook from "./ChartLook.vue";

/**
 * Agent 页 → 回答方式（docs/v2/kernel/answer-style.md 第 5 节）：左边“给谁看”“消息模板”“文档模板”三组清单，右边是选中的那一份；清单最后是图表的风格和主题色（`kind=charts`）。
 * 选中的记在地址里（`?tab=answers&kind=templates&id=alert`，新建是 `new=1`）。只有能管 Agent 的人进得来；
 * “认不出角色时按哪一种”是设置里的一项，能改设置的人才能改。
 */
const route = useRoute();
const router = useRouter();
const lists = ref<AnswerLists | null>(null);
const error = ref("");
async function load() {
  error.value = "";
  try { lists.value = await answerLists(true); }
  catch (e) { error.value = (e as Error).message; }
}
onMounted(load);

const kind = computed<AnswerKind | null>(() => (route.query.kind === "audiences" || route.query.kind === "templates" ? route.query.kind : null));
const charts = computed(() => route.query.kind === "charts");
const creating = computed(() => !!kind.value && route.query.new === "1");
const id = computed(() => (!creating.value && typeof route.query.id === "string" ? route.query.id : null));
const rows = (k: AnswerKind) => (k === "audiences" ? lists.value!.audiences : lists.value!.templates);
const file = computed(() => (lists.value && kind.value && id.value ? rows(kind.value).find((x) => x.id === id.value) ?? null : null));
/** 消息模板和文档模板是同一种文件，按用途分两组；发出前会照它查的那几份标出来。 */
type Group = { kind: AnswerKind; title: string; hint: string; rows: AnswerFile[]; add?: { for: string }; none?: string };
const groups = computed((): Group[] => {
  const { audiences, templates } = lists.value!, use = (x: Template["for"]) => templates.filter((t) => t.for === x);
  return [
    { kind: "audiences", title: "给谁看", hint: "用什么词，哪些细节折叠", rows: audiences },
    { kind: "templates", title: "消息模板", hint: "先说什么，写多长", rows: use("message") },
    { kind: "templates", title: "文档模板", hint: "写文档时用", rows: use("document"), add: { for: "document" }, none: "还没有。新建一份，在规则、档案或设置里选上，写文档就按它写、按它查。" },
  ];
});
const CHECKS = { off: "", note: "会查，只记下来", revise: "会查" };
const checking = (x: AnswerFile) => ("check" in x ? CHECKS[x.check] : "");
const checkHint = (x: AnswerFile) => MODES.find((m) => "check" in x && m.value === x.check)?.hint;

const dirty = ref(false);
async function leave() {
  if (dirty.value && !(await confirmDialog("有未保存的修改，放弃吗？", { okText: "放弃修改", danger: true }))) return false;
  dirty.value = false;
  return true;
}
onBeforeRouteLeave(leave);
onBeforeRouteUpdate(leave);
const go = (query: Record<string, string>) => router.push({ query: { tab: "answers", ...query } });
async function saved(name: string) {
  await load();
  if (creating.value) await router.replace({ query: { tab: "answers", kind: kind.value!, id: name } });
}
async function removed(restored: boolean) {
  if (!restored) await router.replace({ query: { tab: "answers" } });
  await load();
}

// ---- 认不出角色时按哪一种 ----
const mayDefault = computed(() => settingsArea("assistant", "edit"));
const defaultOptions = computed(() => {
  const { audiences, defaultAudience } = lists.value!;
  const list = audiences.map((a) => ({ value: a.id, label: a.name, hint: a.description }));
  return list.some((o) => o.value === defaultAudience) ? list : [{ value: defaultAudience, label: `${defaultAudience}（已经删掉了）`, hint: "换一种" }, ...list];
});
const defaultName = computed(() => defaultOptions.value.find((o) => o.value === lists.value!.defaultAudience)!.label);
async function setDefault(v: string) {
  try {
    // 局部保存会整块替换 `answers`：带上哪些途径查的那几项，不然会被清掉。
    const { config } = await get<{ config: { answers: object } }>("/api/settings");
    await put("/api/settings", { answers: { ...config.answers, defaultAudience: v } });
    await load();
    toast(`认不出角色的人，之后按“${defaultName.value}”写`, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
</script>

<template>
  <div class="agents">
    <aside class="list-col">
      <slot name="tabs" />
      <div class="items">
        <Skeleton v-if="!lists && !error" :rows="8" />
        <p v-else-if="error" class="small hint error">{{ error }}<button type="button" class="btn ghost sm" @click="load">重试</button></p>
        <template v-else-if="lists">
          <div v-if="mayDefault" class="default">
            <span class="small">认不出角色时按哪一种</span>
            <UiSelect :model-value="lists.defaultAudience" size="sm" aria-label="认不出角色时按哪一种" :options="defaultOptions" @change="(v) => setDefault(v as string)" />
          </div>
          <p v-else class="default small muted">认不出角色时按“{{ defaultName }}”写，能改设置的人可以换。</p>
          <template v-for="g in groups" :key="g.title">
            <div class="group row"><span>{{ g.title }} · {{ g.hint }}</span><span class="spacer" /><button type="button" class="add" @click="go({ kind: g.kind, new: '1', ...g.add })"><Icon name="plus" :size="12" />新建</button></div>
            <p v-if="!g.rows.length" class="hint small muted">{{ g.none }}</p>
            <button v-for="x in g.rows" :key="x.id" type="button" class="li" :class="{ on: kind === g.kind && x.id === id }" @click="go({ kind: g.kind, id: x.id })">
              <span class="grow">
                <span class="row"><strong class="ellipsis">{{ x.name }}</strong><span v-if="x.origin !== 'builtin'" class="badge" :class="{ accent: x.origin === 'edited' }">{{ x.origin === "edited" ? "改过" : "自己加的" }}</span><span v-if="checking(x)" class="badge" :title="`发出前照它查一遍。没过时：${checkHint(x)}`">{{ checking(x) }}</span></span>
                <span class="muted small clamp">{{ x.description }}</span>
              </span>
            </button>
          </template>
          <div class="group row"><span>图表 · 画出来的图长什么样</span></div>
          <button type="button" class="li" :class="{ on: charts }" @click="go({ kind: 'charts' })">
            <span class="grow"><strong class="ellipsis">风格和主题色</strong><span class="muted small clamp">写进文档的、发在消息里的各用哪种风格</span></span>
          </button>
        </template>
      </div>
    </aside>
    <main class="detail">
      <AnswerEditor v-if="lists && kind && (creating || file)" :key="`${kind}:${file?.id ?? `new-${route.query.for ?? ''}`}`" :kind="kind" :file="file" :lists="lists" @saved="saved" @removed="removed" @dirty="(on) => (dirty = on)" />
      <ChartLook v-else-if="charts" />
      <div v-else-if="!lists && !error && kind" class="pad"><Skeleton variant="lines" :rows="12" /></div>
      <div v-else class="empty">
        <Icon name="layers" :size="34" />
        <h3>回答方式</h3>
        <p v-if="lists && id">没有这一份，可能已经删掉了。</p>
        <p v-else>同一件事，研发要看接口和错误码，产品要看影响了谁。“给谁看”定用什么词，模板定先说什么、写多长；助手每次回答各按一份来写，发出去之前还能照着查一遍。选一份看看，内置的也能改。</p>
      </div>
    </main>
  </div>
</template>

<style scoped src="../../styles/agents.css"></style>
<style scoped>
.default {
  display: grid;
  gap: 4px;
  margin: 0;
  padding: 6px 10px 8px;
}
.li .row,
.li .clamp {
  margin: 0;
}
.pad {
  padding: 16px 24px;
}
</style>
