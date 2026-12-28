<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from "vue-router";
import { del, get, post, put } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { fmtTime, state, toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import RuleScopes from "../components/RuleScopes.vue";
import RuleSummary from "../components/RuleSummary.vue";
import RuleFirings from "../components/RuleFirings.vue";
import MemberRuleFields from "../components/MemberRuleFields.vue";
import OwnRuleDetail from "../components/OwnRuleDetail.vue";
import WakeList from "../components/WakeList.vue";
import WakeDetail from "../components/WakeDetail.vue";
import { eventOf, ruleAccess, spaceName, type Scope, type SharedRule, type Wake } from "../lib/rule-access";
import { followOf, quietLine, TRIGGERS, type Rule } from "../lib/rule-model";
import { blankRule, canEditSpaceRule, spaceBody } from "../lib/space-rule";
import { blankOwnRule, ownBody, type OwnRule, type OwnRules } from "../lib/own-rule";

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
const title = personal ? "我的规则" : shared ? "共享规则" : "临时唤醒";
const endpoint = personal ? "/api/rules/personal" : shared ? "/api/rules" : "/api/wakes";
/** 自己的规则，和这个人现在能用什么。 */
const own = ref<OwnRules>();
const mayCreate = computed(() => (personal && !!own.value?.edit) || (shared && ruleAccess().spaceEdit));
const selected = computed(() => {
  const value = scope === "wakes" ? route.query.wake : route.query.id;
  return typeof value === "string" ? value : "";
});
const creating = computed(() => mayCreate.value && route.query.new === "1" && !selected.value);
function pick(id?: string, create = false) {
  return router.replace({ query: { scope, ...(create ? { new: "1" } : id ? scope === "wakes" ? { wake: id } : { id } : {}) } });
}

const labelOf = (row: SharedRule | OwnRule) => TRIGGERS.find(t => t.value === eventOf(row))?.label ?? eventOf(row);
const mine = computed(() => own.value?.rules ?? []);
const canChange = (r: Rule) => !personal || (followOf(r) ? r.canEdit === true : !!own.value?.edit);
const follow = (id?: string) => personal && followOf(mine.value.find(r => r.id === id));
const urlFor = (id: string) => `${follow(id) ? "/api/rules" : endpoint}/${encodeURIComponent(id)}`;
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
      const list = await get<OwnRules>(endpoint);
      if (current()) own.value = list;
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

const form = ref<Rule>();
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
  form.value = undefined;
  summary.value = undefined;
  if (loading.value || error.value || scope === "wakes") return;
  if (personal) {
    const r = mine.value.find(p => p.id === id);
    if (create) form.value = blankOwnRule();
    else if (r) form.value = JSON.parse(JSON.stringify(r)) as OwnRule;
  } else if (create) form.value = blankRule(space);
  else if (row.value) {
    // A summary stays read-only even if a direct detail request would return more.
    if (!editable(row.value)) summary.value = row.value;
    else {
      reading.value = true;
      try {
        const detail = await get<SharedRule>(`${endpoint}/${encodeURIComponent(id)}`);
        if (!live || !current()) return;
        if (detail.id !== id || detail.spaceId !== space) throw new Error("当前空间没有这条规则");
        if (canEditSpaceRule(detail, space)) form.value = detail;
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
  if (personal) return mine.value.some(r => r.id === id && (!followOf(r) || canChange(r)));
  if (shared) return id === selected.value && row.value && editable(row.value) && form.value?.id === id && form.value.canEdit === true;
  return wakes.value.some(w => w.id === id);
}
async function save(toggle?: OwnRule) {
  const f = toggle ?? form.value;
  if (!f || !mayWrite(f.id)) return;
  busy.value = true;
  try {
    const next = toggle ? { ...f, enabled: !f.enabled } : f;
    const body = follow(f.id) ? { name: next.name.trim(), enabled: next.enabled } : personal ? ownBody(next) : spaceBody(f, space);
    if (!body.name) return void toast("写一个名字", "error");
    type Result = { id?: string; enabled?: boolean; pendingApproval?: boolean };
    const result = f.id ? await put<Result>(urlFor(f.id), body) : await post<Result>(endpoint, body);
    if (!current()) return;
    saved.value = JSON.stringify(form.value ?? null);
    toast(result?.pendingApproval ? "已提交，等待本机账号持有人确认" : shared && body.enabled && !result?.enabled ? "已保存，等待主人确认启用" : "已保存", "ok");
    if (!toggle && !f.id) await pick(result?.id);
    await load();
  } catch (e) {
    if (current()) toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
async function remove(item: Rule | Wake) {
  const id = item.id;
  if (!id || !mayWrite(id)) return;
  const cancel = "note" in item;
  const ok = await confirmDialog(cancel ? "取消这个唤醒？" : follow(id) ? "删除规则并结束进行中的跟进？" : "删除这条规则？", {
    message: cancel ? item.note : item.name, danger: true, okText: cancel ? "取消唤醒" : "删除",
  });
  if (!ok || !mayWrite(id)) return;
  busy.value = true;
  try {
    await del(urlFor(id));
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
              <div v-if="r.description !== r.name" class="muted small clamp">{{ r.description }}</div>
              <div v-if="r.enabled && r.stopped" class="warn-text small">不触发：{{ r.stopped }}</div>
              <div class="small muted"><template v-if="followOf(r)">持续跟进 · </template>{{ labelOf(r) }} · {{ r.lastFiredAt ? `上次触发 ${fmtTime(r.lastFiredAt)}` : "还没有触发过" }}</div>
            </button>
            <UiCheckbox v-if="canChange(r)" :model-value="r.enabled" switch size="sm" :disabled="busy || dirty" :aria-label="`启用 ${r.name}`" @change="save(r)" />
          </div>
          <WakeList :wakes="wakes" :selected="selected" @pick="pick" @cancel="remove" />
          <p v-if="!count" class="muted small hint">还没有{{ personal ? "自己的规则" : title }}。{{ mayCreate ? "点“新建”添加一条。" : "" }}</p>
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
          <input v-model="form.name" class="input title" :readonly="!canChange(form)" maxlength="60" aria-label="规则名" placeholder="规则名" />
          <template v-if="canChange(form)">
            <UiCheckbox v-model="form.enabled" switch>启用</UiCheckbox>
            <button class="btn sm primary" :disabled="busy || !dirty" @click="save()">保存</button>
          </template>
          <button v-if="form.id && (!follow(form.id) || canChange(form))" class="btn ghost sm danger" @click="remove(form)">删除</button>
        </header>
        <template v-if="personal && followOf(form)">
          <section class="block">
            <strong>持续跟进</strong>
            <p v-if="!form.follow" class="muted small">这条跟进的权限已变化，当前只能查看规则摘要。</p>
            <dl v-else class="ro-facts">
              <dt>空间</dt><dd>{{ spaceName(form.follow.spaceId) }}</dd>
              <dt>开始时机</dt><dd>{{ form.description }}</dd>
              <dt v-if="form.conditionText">条件</dt><dd v-if="form.conditionText">{{ form.conditionText }}</dd>
              <dt>跟进内容</dt><dd class="note">{{ form.follow.note }}</dd>
            </dl>
          </section>
          <RuleFirings v-if="form.follow" :firings="mine.find(r => r.id === form?.id)?.firings ?? []" :hits="form.hits ?? 0" follow />
        </template>
        <OwnRuleDetail v-else-if="personal && own" v-model="form" :own="own" :dirty="dirty" />
        <MemberRuleFields v-else v-model="form" />
      </div>
      <div v-else-if="!loading && !error" class="empty">
        <Icon name="zap" :size="34" />
        <h3>{{ title }}</h3>
        <p v-if="selected">找不到这条记录，可能已删除或不在当前范围内。</p>
        <p v-else-if="personal">在你看得到的事上触发：群里有人说了什么、文档改了、自己的运行结束了、到了某个时间。触发后告诉你，{{ own?.ai ? "或者先交给助手处理" : "" }}结果只给你。</p>
        <p v-else-if="shared">选择一条规则，查看它在什么情况下触发、触发后做什么。</p>
        <p v-else>助手为后续工作设置的唤醒会列在这里。可以查看或取消，触发或到期后自动移除。</p>
      </div>
    </main>
  </div>
</template>

<style scoped src="../styles/rules.css"></style>
