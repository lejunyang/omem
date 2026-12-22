<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from "vue-router";
import { del, get, post, put } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { fmtTime, state, toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import RuleScopes from "../components/RuleScopes.vue";
import RuleSummary from "../components/RuleSummary.vue";
import SpaceRuleFields from "../components/SpaceRuleFields.vue";
import WakeList from "../components/WakeList.vue";
import WakeDetail from "../components/WakeDetail.vue";
import { eventOf, ruleAccess, spaceName, type Scope, type SharedRule, type Wake } from "../lib/rule-access";
import { quietLine, TRIGGERS, type Rule } from "../lib/rule-model";
import { blankRule, canEditSpaceRule, spaceBody } from "../lib/space-rule";

const props = defineProps<{ scope: Scope }>();
const router = useRouter();
const route = useRoute();
// Rules.vue remounts this view when the account, space, permissions or scope change.
const scope = props.scope, user = state.me?.id, space = state.space;
let active = true;
onBeforeUnmount(() => { active = false; });
const current = () => active && user === state.me?.id && space === state.space && ruleAccess()[scope];
const personal = scope === "personal";
const shared = scope === "shared";
const title = personal ? "个人规则" : shared ? "共享规则" : "临时唤醒";
const endpoint = personal ? "/api/rules/personal" : shared ? "/api/rules" : "/api/wakes";
const mayCreate = computed(() => personal || (shared && ruleAccess().spaceEdit));
const selected = computed(() => {
  const value = scope === "wakes" ? route.query.wake : route.query.id;
  return typeof value === "string" ? value : "";
});
const creating = computed(() => mayCreate.value && route.query.new === "1" && !selected.value);
function pick(id?: string, create = false) {
  return router.replace({ query: { scope, ...(create ? { new: "1" } : id ? scope === "wakes" ? { wake: id } : { id } : {}) } });
}

type Kind = "ask" | "code" | "agent";
type Personal = { id?: string; name: string; event: "run.done" | "run.failed"; kinds: Kind[]; enabled: boolean; lastAt?: string };
const events = [{ value: "run.done" as const, label: "运行结束" }, { value: "run.failed" as const, label: "运行失败" }];
const kinds = [{ value: "ask" as const, label: "问答" }, { value: "code" as const, label: "编码" }, { value: "agent" as const, label: "Agent" }];
const labelOf = (row: SharedRule) => TRIGGERS.find(t => t.value === eventOf(row))?.label ?? eventOf(row);
const mine = ref<Personal[]>([]);
const rules = ref<SharedRule[]>([]);
const wakes = ref<Wake[]>([]);
const wake = computed(() => !loading.value && !error.value ? wakes.value.find(w => w.id === selected.value) : undefined);
const row = computed(() => rules.value.find(r => r.id === selected.value));
const loading = ref(true);
const error = ref("");
const busy = ref(false);
const count = computed(() => rules.value.length + mine.value.length + wakes.value.length);
const editable = (r: SharedRule) => ruleAccess().spaceEdit && canEditSpaceRule(r, space);

async function load() {
  if (!current()) return;
  error.value = "";
  loading.value = true;
  try {
    if (personal) {
      const list = await get<Personal[]>(endpoint);
      if (current()) mine.value = list;
    } else if (shared) {
      const list = await get<SharedRule[]>(`${endpoint}?space=${encodeURIComponent(space)}`);
      if (current()) rules.value = list.filter(r => r.spaceId === space || (!r.spaceId && ruleAccess().globalView));
    } else {
      const list = await get<Wake[]>(endpoint);
      if (current()) wakes.value = list;
    }
  } catch (e) {
    if (current()) error.value = (e as Error).message;
  } finally {
    if (current()) loading.value = false;
  }
}
void load();

const ownForm = ref<Personal>();
const spaceForm = ref<Rule>();
const form = computed(() => ownForm.value ?? spaceForm.value);
const summary = ref<SharedRule>();
const reading = ref(false);
const detailError = ref("");
const retry = ref(0);
const saved = ref("");
const dirty = computed(() => !!form.value && JSON.stringify(form.value) !== saved.value);
const discard = () => !dirty.value || confirmDialog("有未保存的修改，放弃吗？", { okText: "放弃修改", danger: true });
onBeforeRouteLeave(discard);
onBeforeRouteUpdate(discard);
watch([selected, creating, loading, retry], async ([id, create], _, cleanup) => {
  let live = true;
  cleanup(() => { live = false; });
  reading.value = false;
  detailError.value = "";
  spaceForm.value = undefined;
  ownForm.value = undefined;
  summary.value = undefined;
  if (loading.value || error.value || scope === "wakes") return;
  if (personal) {
    const r = mine.value.find(p => p.id === id);
    if (create) ownForm.value = { name: "", enabled: true, event: "run.done", kinds: [] };
    else if (r) ownForm.value = { ...r, kinds: [...(r.kinds ?? [])] };
  } else if (create) spaceForm.value = blankRule(space);
  else if (row.value) {
    // A summary stays read-only even if a direct detail request would return more.
    if (!editable(row.value)) summary.value = row.value;
    else {
      reading.value = true;
      try {
        const detail = await get<SharedRule>(`${endpoint}/${encodeURIComponent(id)}`);
        if (!live || !current()) return;
        if (detail.id !== id || detail.spaceId !== space) throw new Error("当前空间没有这条规则");
        if (canEditSpaceRule(detail, space)) spaceForm.value = detail;
        else summary.value = detail;
      } catch (e) {
        if (live && current()) detailError.value = (e as Error).message;
      } finally {
        if (live) reading.value = false;
      }
    }
  }
  if (live) saved.value = JSON.stringify(form.value ?? null);
}, { immediate: true });

function mayWrite(id?: string) {
  if (!current() || busy.value || loading.value || error.value) return false;
  if (!id) return creating.value;
  if (personal) return mine.value.some(r => r.id === id);
  if (shared) return id === selected.value && row.value && editable(row.value) && spaceForm.value?.id === id && spaceForm.value.canEdit === true;
  return wakes.value.some(w => w.id === id);
}
async function save(toggle?: Personal) {
  const f = toggle ?? form.value;
  if (!f || !mayWrite(f.id)) return;
  if (!f.name.trim()) return toast("请写一个规则名", "error");
  busy.value = true;
  try {
    const body = "trigger" in f
      ? spaceBody(f, space)
      : { name: f.name.trim(), event: f.event, kinds: f.kinds?.length ? f.kinds : undefined, enabled: toggle ? !f.enabled : f.enabled };
    type Result = { id?: string; enabled?: boolean };
    const result = f.id ? await put<Result>(`${endpoint}/${encodeURIComponent(f.id)}`, body) : await post<Result>(endpoint, body);
    if (!current()) return;
    saved.value = JSON.stringify(form.value ?? null);
    toast(shared && body.enabled && !result?.enabled ? "已保存，等待主人确认启用" : "已保存", "ok");
    if (!toggle && !f.id) await pick(result?.id);
    await load();
  } catch (e) {
    if (current()) toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
async function remove(item: Personal | Rule | Wake) {
  const id = item.id;
  if (!id || !mayWrite(id)) return;
  const cancel = "note" in item;
  const ok = await confirmDialog(cancel ? "取消这个唤醒？" : "删除这条规则？", {
    message: cancel ? item.note : item.name, danger: true, okText: cancel ? "取消唤醒" : "删除",
  });
  if (!ok || !mayWrite(id)) return;
  busy.value = true;
  try {
    await del(`${endpoint}/${encodeURIComponent(id)}`);
    if (!current()) return;
    saved.value = JSON.stringify(form.value ?? null);
    if (id === selected.value) await pick();
    await load();
  } catch (e) {
    if (current()) toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="rules">
    <aside class="list-col" :inert="busy || undefined">
      <RuleScopes />
      <div class="head row">
        <strong class="grow ro-title ellipsis">{{ title }}{{ shared ? " · " + spaceName(space) : "" }}</strong>
        <button v-if="mayCreate && !error" class="btn ghost sm" :disabled="loading || busy" @click="pick(undefined, true)"><Icon name="plus" :size="15" />新建</button>
      </div>
      <div class="items">
        <Skeleton v-if="loading" :rows="5" />
        <p v-else-if="error" role="alert" class="hint small">{{ error }} <button class="btn sm" @click="load">重试</button></p>
        <template v-else>
          <div v-for="r in rules" :key="r.id" class="li" :class="{ on: r.id === selected }">
            <button type="button" class="grow pick" @click="pick(r.id)">
              <div class="row"><strong class="ellipsis">{{ r.name }}</strong><span v-if="!editable(r)" class="badge">只读</span></div>
              <div class="muted small clamp">{{ r.description }}</div>
              <div v-if="r.quietStats" class="muted small">{{ quietLine(r.quietStats) }}</div>
              <div class="muted small">{{ spaceName(r.spaceId) }} · {{ labelOf(r) }} · {{ r.enabled ? "开着" : "关着" }}</div>
            </button>
          </div>
          <div v-for="r in mine" :key="r.id" class="li" :class="{ on: r.id === selected }">
            <button class="grow pick" type="button" @click="pick(r.id)">
              <div class="ellipsis">{{ r.name }}</div>
              <div class="small muted">{{ r.event === "run.done" ? "运行结束" : "运行失败" }} · {{ r.kinds?.length ? kinds.filter(k => r.kinds.includes(k.value)).map(k => k.label).join("、") : "全部类型" }}</div>
            </button>
            <UiCheckbox :model-value="r.enabled" switch size="sm" :disabled="busy || dirty" :aria-label="`启用 ${r.name}`" @change="save(r)" />
          </div>
          <WakeList :wakes="wakes" :selected="selected" @pick="pick" @cancel="remove" />
          <p v-if="!count" class="muted small hint">还没有{{ title }}。{{ mayCreate ? "点“新建”添加一条。" : "" }}</p>
        </template>
      </div>
    </aside>
    <main class="detail">
      <Skeleton v-if="reading" :rows="4" />
      <p v-else-if="detailError" role="alert" class="hint">{{ detailError }} <button class="btn sm" @click="retry++">重试</button></p>
      <WakeDetail v-else-if="wake" :selected-wake="wake" @cancel="remove" />
      <RuleSummary v-else-if="summary" :rule="summary" />
      <div v-else-if="form" :key="selected" class="page" :inert="busy || undefined">
        <header class="dh row">
          <input v-model="form.name" class="input title" maxlength="60" aria-label="规则名" placeholder="规则名" />
          <UiCheckbox v-model="form.enabled" switch>启用</UiCheckbox>
          <button class="btn sm primary" :disabled="busy || !dirty" @click="save()">保存</button>
          <button v-if="form.id" class="btn ghost sm danger" @click="remove(form)">删除</button>
        </header>
        <template v-if="ownForm">
          <p class="muted small">个人规则只适用于你自己的运行。留空类型时，三类运行都包括在内。</p>
          <section class="block">
            <div class="block-head"><h3>什么时候</h3>
              <UiSegmented v-model="ownForm.event" size="sm" :options="events" aria-label="运行事件" />
            </div>
            <div class="row wrap">
              <UiCheckbox v-for="k in kinds" :key="k.value" v-model="ownForm.kinds" :value="k.value" :aria-label="k.label">{{ k.label }}</UiCheckbox>
            </div>
          </section>
          <p v-if="ownForm.lastAt" class="muted small">上次触发于 {{ fmtTime(ownForm.lastAt) }}</p>
        </template>
        <SpaceRuleFields v-else-if="spaceForm" v-model="spaceForm" />
      </div>
      <div v-else-if="!loading && !error" class="empty">
        <Icon name="zap" :size="34" />
        <h3>{{ title }}</h3>
        <p v-if="selected">找不到这条记录，可能已删除或不在当前范围内。</p>
        <p v-else-if="personal">自己的问答、编码或 Agent 运行结束时，按个人规则提醒你。</p>
        <p v-else-if="shared">选择一条规则，查看它在什么情况下触发、触发后做什么。</p>
        <p v-else>助手为后续工作设置的唤醒会列在这里。可以查看或取消，触发或到期后自动移除。</p>
      </div>
    </main>
  </div>
</template>

<style scoped src="../styles/rules.css"></style>
