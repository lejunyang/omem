<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { get, post, put } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { toast } from "../../../store";
import HelpTip from "../../../ui/HelpTip.vue";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import SearchPlanHistory from "./SearchPlanHistory.vue";
import SearchPlanTrial from "./SearchPlanTrial.vue";
import {
  changedCount, changeOf, draftOf, FIELDS, fieldText, hereLevels, hereText, inherited, levels, rerankLevels, rerankText, ROUTE_HINT, routeLevels, routeText, withField,
  type Draft, type Field, type PlanKind, type PlanView, type Trial,
} from "../lib/plan";

/**
 * 改检索方式（`/api/search/plan`）：一类内容一行，下面收着几种找法、重排和本空间的内容。灰字是这一层没写、现在照着用的值，
 * 改过的深色，行尾能恢复。改动先留在页面上，拿真实问题试过再存，存过的能一版一版往回退。`space` 不传是全局。
 */
const props = defineProps<{ space?: string }>();
const emit = defineEmits<{ saved: []; dirty: [dirty: boolean] }>();

const path = "/api/search/plan";
const where = computed(() => (props.space ? { space: props.space } : {}));
const view = ref<PlanView | null>(null), draft = ref<Draft>({ kinds: {}, routes: {} }), reason = ref("");
const error = ref(""), failure = ref("");
let seq = 0;
async function load() {
  const request = ++seq;
  view.value = null;
  error.value = "";
  try {
    const r = await get<PlanView>(path + (props.space ? `?space=${encodeURIComponent(props.space)}` : ""));
    if (request === seq) show(r);
  } catch (e) {
    if (request === seq) error.value = (e as Error).message;
  }
}
function show(r: PlanView) {
  view.value = r;
  draft.value = draftOf(r);
  reason.value = failure.value = "";
  forget();
  more.value ||= !!(Object.keys(draft.value.routes).length || draft.value.rerank !== undefined || draft.value.here !== undefined);
}
onMounted(load);
watch(() => props.space, load);

// ---------------------------------------------------------------- rows
const CAPS: Record<Field, string> = { weight: "算几份", max: "一次最多", days: "只看最近", halfLife: "旧的往后排" };
const HELP: Record<Field, string> = {
  weight: "1 份是照常，多一点就靠前不少：1.1 份挪几名，1.2 份挪十来名，1.5 份以上基本整类在最前。0 份是不查，点名要查时照样查。",
  max: "结果里这一类最多出现几条。",
  days: "更早的不出现在结果里。",
  halfLife: "份量有一半看新旧，每过这么久这一半减半。再旧的也还在，只是靠后。",
};
const own = (name: string, field: Field) => draft.value.kinds[name]?.[field];
/** 往里缩几层：只属于一类的缩在那一类下面。 */
const depth = (k: PlanKind): number => { const up = k.in.length === 1 && view.value!.kinds.find((x) => x.name === k.in[0]); return up ? 1 + depth(up) : 0; };
const unset = (name: string, field: Field) => inherited(view.value!, draft.value, name, field);
const off = (name: string) => (own(name, "weight") ?? unset(name, "weight").value) === 0;
const from = (k: PlanKind, field: Field) => { const at = unset(k.name, field).from; return own(k.name, field) !== undefined ? undefined : at === "默认" ? "没改过，照默认" : `没在这里改，跟“${at}”`; };
function set(name: string, field: Field, value: number | null) {
  if (value !== null) draft.value = withField(view.value!, draft.value, name, field, value);
}
function restore(name: string) {
  const { [name]: _, ...kinds } = draft.value.kinds;
  draft.value = { ...draft.value, kinds };
}

/** 几种找法、重排和本空间的内容：很少要动，收着。 */
const more = ref(false);
const above = computed(() => (view.value ? draftOf({ patch: view.value.above, routes: view.value.routes }) : null));
const others = computed(() => {
  const v = view.value!, d = draft.value, up = above.value!;
  const rerank = up.rerank ?? v.rerank ?? undefined;
  const put = <K extends "rerank" | "here">(key: K, usual: number | undefined) => (value: number | null) => {
    const { [key]: _, ...rest } = d;
    draft.value = value === null || value === usual ? rest : { ...rest, [key]: value };
  };
  return [
    ...v.routes.map((r) => {
      const usual = up.routes[r.name] ?? r.usual;
      return {
        key: r.name, label: r.label, hint: ROUTE_HINT[r.name], now: d.routes[r.name], usual: routeText(usual), options: routeLevels(d.routes[r.name]),
        set(value: number | null) {
          const { [r.name]: _, ...routes } = d.routes;
          draft.value = { ...d, routes: value === null || value === usual ? routes : { ...routes, [r.name]: value } };
        },
      };
    }),
    { key: "rerank", label: "重排", hint: v.rerank === null ? "重排没打开，在“设置 → 检索与记忆”里打开以后这里才管用。" : "让重排模型重新排前几条：准一些，也慢一些。", now: d.rerank, usual: rerank === undefined ? "没打开" : rerankText(rerank), options: rerankLevels(d.rerank), set: put("rerank", rerank) },
    { key: "here", label: props.space ? "这个空间自己的内容" : "发起搜索的空间自己的内容", hint: "一起查别的空间时，要不要先照顾自己的。", now: d.here, usual: hereText(up.here ?? 1), options: hereLevels(d.here), set: put("here", up.here ?? 1) },
  ];
});

// ---------------------------------------------------------------- try, save, go back
const change = computed(() => (view.value ? changeOf(view.value, draft.value) : null));
const text = computed(() => JSON.stringify(change.value));
watch(change, (c) => emit("dirty", !!c));
const trial = ref<Trial | null>(null), tried = ref(""), busy = ref<"" | "try" | "save" | "revert">("");
/** 试过以后又改了的，那次的结果就不作数。 */
const shown = computed(() => (trial.value && change.value && tried.value === text.value ? trial.value : null));
const finished = computed(() => !!shown.value?.result);
const result = ref<{ $el: HTMLElement }>();
// 开始试和试完时，结果不在眼前就滚过去。
watch(() => [!!shown.value, finished.value], ([now]) => void (now && nextTick(() => result.value?.$el.scrollIntoView({ block: "nearest" }))));
let timer: ReturnType<typeof setTimeout> | undefined;
function forget() {
  clearTimeout(timer);
  trial.value = null;
  tried.value = "";
}
onBeforeUnmount(forget);
/** 中途又改了也接着问，改回来时结果还用得上。另起了一次、存了或放弃了就停。 */
function follow(t: Trial, what: string) {
  if (tried.value !== what) return;
  trial.value = t;
  if (t.result || t.error) return;
  timer = setTimeout(async () => {
    try { follow(await get<Trial>(`${path}/try/${t.id}`), what); } catch (e) {
      if (tried.value === what) { forget(); failure.value = (e as Error).message; }
    }
  }, 1500);
}
async function act(what: "try" | "save" | "revert", work: () => Promise<void>) {
  busy.value = what;
  failure.value = "";
  try { await work(); } catch (e) { failure.value = (e as Error).message; } finally { busy.value = ""; }
}
const attempt = () => act("try", async () => {
  forget();
  const what = tried.value = text.value;
  follow(await post<Trial>(`${path}/try`, { ...where.value, ...change.value }), what);
});
const save = () => act("save", async () => {
  show(await put<PlanView>(path, { ...where.value, ...change.value, ...(reason.value.trim() ? { reason: reason.value.trim() } : {}) }));
  toast("存好了，下一次搜索就按新的来", "ok");
  emit("saved");
});
async function revert() {
  if (!(await confirmDialog("退回上一版？", { message: `恢复成它换掉的那一版，下一次搜索就按那一版查。${change.value ? "页面上没保存的改动会丢掉。" : ""}`, okText: "退回" }))) return;
  await act("revert", async () => {
    show(await post<PlanView>(`${path}/revert`, where.value));
    toast("已退回上一版", "ok");
    emit("saved");
  });
}
</script>

<template>
  <div v-if="!view">
    <Skeleton v-if="!error" :rows="6" />
    <p v-else class="muted small">{{ error }}</p>
  </div>
  <div v-else class="plan">
    <div class="kinds">
      <div class="plan-row plan-head">
        <span class="wide">哪一类</span>
        <HelpTip v-for="f in FIELDS" :key="f" class="cap" :text="HELP[f]">{{ CAPS[f] }}</HelpTip>
        <span class="wide" />
      </div>
      <div v-for="k in view.kinds" :key="k.name" class="plan-row" :class="{ changed: !!draft.kinds[k.name], off: off(k.name) }" :style="{ '--depth': depth(k) }" role="group" :aria-label="k.label">
        <span class="name">{{ k.label }}</span>
        <div v-for="f in FIELDS" :key="f" class="cell" :title="from(k, f)">
          <UiSelect
            v-if="f === 'weight' || !off(k.name)" variant="inline" :model-value="own(k.name, f) ?? null" :options="levels(f, own(k.name, f))"
            :placeholder="fieldText(f, unset(k.name, f).value)" :aria-label="`${k.label}：${CAPS[f]}`" @change="(v) => set(k.name, f, v)"
          />
          <span v-else class="none" aria-hidden="true">—</span>
        </div>
        <button v-if="draft.kinds[k.name]" type="button" class="btn ghost sm undo" :aria-label="`${k.label}恢复${space ? '成跟全局一样' : '默认'}`" @click="restore(k.name)">恢复</button>
        <span v-else class="undo" />
      </div>
    </div>

    <div class="plan-more">
      <button type="button" class="btn ghost sm" :aria-expanded="more" @click="more = !more"><Icon :name="more ? 'down' : 'right'" :size="13" />几种找法、重排和{{ space ? "本空间" : "发起空间" }}的内容</button>
    </div>
    <template v-if="more">
      <div v-for="o in others" :key="o.key" class="plan-row short" :class="{ changed: o.now !== undefined }" role="group" :aria-label="o.label">
        <span class="name">{{ o.label }}<span v-if="o.hint" class="hint">{{ o.hint }}</span></span>
        <div class="cell"><UiSelect variant="inline" :model-value="o.now ?? null" :options="o.options" :placeholder="o.usual" :aria-label="o.label" @change="o.set" /></div>
        <button v-if="o.now !== undefined" type="button" class="btn ghost sm undo" :aria-label="`${o.label}恢复`" @click="o.set(null)">恢复</button>
        <span v-else class="undo" />
      </div>
    </template>

    <SearchPlanTrial v-if="shown" ref="result" class="plan-part" :trial="shown" :space="space" />
    <p v-if="failure" class="plan-part bad small" role="alert">{{ failure }}</p>
    <div v-if="change" class="plan-foot">
      <span class="small">改了 {{ changedCount(change) }} 处，还没保存</span>
      <input v-model="reason" class="input sm why" maxlength="500" placeholder="为什么改（可不填）" aria-label="为什么改" />
      <span class="acts">
        <button type="button" class="btn ghost sm" :disabled="!!busy" @click="show(view)">放弃</button>
        <button type="button" class="btn sm" :class="{ primary: !finished }" :disabled="!!busy || (!!shown && !finished && !shown.error)" @click="attempt">{{ shown && !shown.error ? (finished ? "再试一次" : "在试…") : "先试试" }}</button>
        <button type="button" class="btn sm" :class="{ primary: finished }" :disabled="!!busy" @click="save">{{ busy === "save" ? "保存中…" : "保存" }}</button>
      </span>
    </div>

    <SearchPlanHistory v-if="view.history.length" class="plan-part" :history="view.history" :people="view.people" :busy="!!busy" @revert="revert" />
  </div>
</template>

<style scoped>
.plan, .kinds { display: grid; min-width: 0; }
.plan-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 76px 84px 84px 100px 52px;
  gap: 4px 8px;
  align-items: center;
  padding: 4px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.plan-row.short { grid-template-columns: minmax(0, 1fr) 100px 52px; }
/* 抽屉里边留了 18px，表头和底下那条要贴到边上。 */
.plan-head { position: sticky; top: -18px; z-index: 1; padding-block: 8px; background: var(--panel); font-size: 12px; color: var(--muted); }
.cap { white-space: nowrap; }
.name { padding-left: calc(var(--depth, 0) * 18px); font-size: 14px; line-height: 1.5; color: var(--ink-2); min-width: 0; overflow-wrap: anywhere; }
.changed .name { color: var(--ink); font-weight: 600; }
.off:not(.changed) .name { color: var(--muted); }
.hint { display: block; font-size: 12px; font-weight: 400; color: var(--muted); }
.cell { min-width: 0; font-size: 13px; }
/* 一屏七十来个下拉：不画框，改过的自然跳出来；上下留够手指点的地方。 */
.cell :deep(.ui-select.inline) { margin-left: -4px; padding-block: 4px; }
.cell :deep(.ui-select.inline.empty) { color: var(--muted); }
.none { color: var(--muted); }
.undo { justify-self: end; }
.plan-more { padding: 6px 0; border-top: 1px solid var(--line); }
.plan-more .btn { margin-left: -10px; }
/* 下面粘着的那条会盖住一截，滚过来时让出它的高度。 */
.plan-part { margin: 0; padding: 12px 0; border-top: 1px solid var(--line); min-width: 0; scroll-margin-bottom: 110px; }
.bad { color: var(--danger); overflow-wrap: anywhere; }
.plan-foot {
  position: sticky;
  bottom: -18px;
  z-index: 1;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 0;
  border-top: 1px solid var(--line);
  background: var(--panel);
}
.why { flex: 1 1 160px; min-width: 0; }
.acts { display: flex; gap: 8px; margin-left: auto; }
@media (max-width: 760px) {
  /* 名字占一行，四项在下一行，对着粘在顶上的表头。 */
  .plan-head .wide { display: none; }
  .plan-row:not(.short) { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 0 4px; }
  .plan-row:not(.short) .name { grid-column: 1 / 4; }
  .plan-row:not(.short) .undo { grid-column: 4; grid-row: 1; }
}
</style>
