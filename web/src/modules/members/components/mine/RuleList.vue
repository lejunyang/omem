<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { del, put } from "../../../../api";
import { confirmDialog } from "../../../../lib/dialog";
import { toast } from "../../../../store";
import HelpText from "../../../../ui/HelpText.vue";
import Icon from "../../../../ui/Icon.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import { collectLabel, conditionText, draftOf, moved, newDraft, scopeLabel, type Rule } from "../../lib/my-material";
import { rulesAt, useMyMaterial } from "../../lib/use-my-material";

/**
 * 规则：一条一行人话，能开关、改、删，拖左边的把手排序；把手上按上下键一样能调。`everyone`：是主人写给所有人的全局规则，
 * 在 设置 → 采集 里改；账号页上 `readonly`，只列生效的。标题下面那句由放它的页面写（默认槽）。
 */
const props = defineProps<{ everyone?: boolean; readonly?: boolean }>();
const { info, load, changed, editing, names } = useMyMaterial();
const key = props.everyone ? "everyone" : "rules", at = rulesAt(props.everyone);
const list = ref<HTMLElement>();
/** 拖着的时候先按这个顺序画，松手才存。 */
const order = ref<Rule[] | null>(null);
const rules = computed(() => order.value ?? info.value![key].filter((r) => !props.readonly || r.enabled));
const said = ref("");

async function store(next: Rule[]) {
  const before = info.value![key];
  if (next.map((r) => r.id).join() === before.map((r) => r.id).join()) return void (order.value = null);
  info.value![key] = next;
  order.value = null;
  try {
    await put(`${at}/order`, { ids: next.map((r) => r.id) });
    void changed();
  } catch (e) {
    toast((e as Error).message, "error");
    void load();
  }
}
function onKey(e: KeyboardEvent, i: number) {
  const to = e.key === "ArrowUp" ? i - 1 : e.key === "ArrowDown" ? i + 1 : -1;
  if (to < 0 || to >= rules.value.length) return;
  e.preventDefault();
  const { id, name } = rules.value[i];
  void store(moved(rules.value, i, to));
  said.value = `“${name}”现在排第 ${to + 1}`;
  void nextTick(() => list.value?.querySelector<HTMLElement>(`[data-rule="${id}"] .grip`)?.focus());
}
/** 指针拖动：鼠标和手指一样。 */
const held = ref<string | null>(null);
function hold(e: PointerEvent, id: string) {
  if (e.button || rules.value.length < 2) return;
  held.value = id;
  order.value = [...rules.value];
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}
function drag(e: PointerEvent) {
  if (!held.value || !order.value || !list.value) return;
  const rows = [...list.value.querySelectorAll<HTMLElement>("[data-rule]")], from = order.value.findIndex((r) => r.id === held.value);
  const to = rows.filter((row, i) => { const box = row.getBoundingClientRect(); return i !== from && e.clientY > box.top + box.height / 2; }).length;
  if (to !== from) order.value = moved(order.value, from, to);
}
function drop() {
  if (!held.value) return;
  held.value = null;
  if (order.value) void store(order.value);
}

async function toggle(r: Rule, enabled: boolean) {
  try {
    await put(`${at}/rules/${r.id}`, { enabled });
    toast(enabled ? `“${r.name}”生效了` : `“${r.name}”先停着`, "ok");
    await changed();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function remove(r: Rule) {
  const message = r.scope === "private" ? "已经是仅私下的内容不会自动放开，要放开就去“已采集的内容”里逐个改。" : r.collect ? "以前按它没采集的不会补回来，之后的新内容按后面的规则和默认走。" : "";
  if (!(await confirmDialog(`删掉规则“${r.name}”？`, { message, okText: "删掉", danger: true }))) return;
  try {
    await del(`${at}/rules/${r.id}`);
    await changed();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
</script>

<template>
  <section class="card set-card">
    <header class="set-card-head">
      <div class="set-card-title"><h3 class="set-title">{{ everyone ? "全局规则" : "我的规则" }}</h3><button v-if="!readonly" type="button" class="btn sm" @click="editing = newDraft({ everyone })"><Icon name="plus" :size="13" />加一条</button></div>
      <HelpText><slot>只管你自己采集的这一份。从上往下看，“怎么处理”和“谁能看到”各取第一条填了它的。单独设过的会话和文档不受规则影响。</slot></HelpText>
    </header>
    <p v-if="!rules.length" class="set-pad none small">{{ everyone ? "还没有全局规则。比如“名字带‘聚餐’的群不采集”“免打扰的群里，名字带‘值班’的照常采集”。" : "还没有规则。比如“免打扰的都不采集，但名字带‘值班’的照常采集”“和小王的单聊仅私下”，也可以直接跟助手说。" }}</p>
    <ol v-else ref="list" class="rules" :class="{ dragging: held }">
      <li v-for="(r, i) in rules" :key="r.id" class="rule" :class="{ off: !r.enabled, held: held === r.id, fixed: readonly }" :data-rule="r.id">
        <button v-if="!readonly" type="button" class="grip" :disabled="rules.length < 2" :aria-label="`“${r.name}”排第 ${i + 1}，共 ${rules.length} 条；按上下键调先后`" title="拖动，或按上下键，调先后"
          @keydown="onKey($event, i)" @pointerdown="hold($event, r.id)" @pointermove="drag" @pointerup="drop" @pointercancel="drop">
          <svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true"><circle v-for="n in 6" :key="n" :cx="n % 2 ? 2.5 : 7.5" :cy="3 + Math.floor((n - 1) / 2) * 5" r="1.2" fill="currentColor" /></svg>
        </button>
        <span class="n muted small" aria-hidden="true">{{ i + 1 }}</span>
        <component :is="readonly ? 'div' : 'button'" class="text" v-bind="readonly ? {} : { type: 'button', 'aria-label': `改规则“${r.name}”` }" @click="readonly || (editing = draftOf(r, everyone))">
          <strong>{{ r.name }}</strong>
          <span v-if="conditionText(r.conditions, r.says, names) !== r.name" class="small cond">{{ conditionText(r.conditions, r.says, names) }}</span>
        </component>
        <span class="does">
          <span v-if="r.collect" class="badge" :class="{ warn: r.collect === 'skip' }">{{ collectLabel(r.collect) }}</span>
          <span v-if="r.scope" class="badge" :class="{ accent: r.scope === 'shared' }">{{ scopeLabel(r.scope) }}</span>
        </span>
        <span v-if="!readonly" class="acts">
          <UiCheckbox :model-value="r.enabled" switch size="sm" :aria-label="`“${r.name}”生效`" @change="(v) => toggle(r, v)" />
          <button type="button" class="btn ghost sm icon" :aria-label="`删掉“${r.name}”`" title="删掉" @click="remove(r)"><Icon name="trash" :size="14" /></button>
        </span>
      </li>
    </ol>
    <span class="live" role="status" aria-live="polite">{{ said }}</span>
  </section>
</template>

<style scoped>
.none { margin: 0; color: var(--ink-2); font-size: 13px; }
.rules { margin: 0; padding: 0; list-style: none; }
.rules.dragging { user-select: none; }
.rule { display: grid; grid-template-columns: 26px 18px minmax(0, 1fr) auto auto; align-items: center; gap: 4px 8px; padding: 10px 18px 10px 10px; border-top: 1px solid var(--line); background: var(--panel); }
.rule:last-child { border-radius: 0 0 var(--radius) var(--radius); }
.rule.held { position: relative; z-index: 1; box-shadow: var(--shadow-lg); }
.rule.fixed { grid-template-columns: 18px minmax(0, 1fr) auto; padding-left: 18px; }
.fixed .text { cursor: default; }
.fixed .text:hover strong { text-decoration: none; }
.grip { display: grid; place-items: center; width: 26px; height: 32px; padding: 0; border: 0; border-radius: 6px; background: none; color: var(--muted); cursor: grab; touch-action: none; }
.grip:hover:not(:disabled) { background: var(--hover); color: var(--ink); }
.grip:disabled { opacity: 0.35; cursor: default; }
.held .grip { cursor: grabbing; }
.n { text-align: right; font-variant-numeric: tabular-nums; }
.text { display: grid; gap: 2px; min-width: 0; padding: 2px 0; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
.text strong { font-size: 14px; font-weight: 550; }
.text:hover strong { text-decoration: underline; text-underline-offset: 3px; }
.cond { color: var(--ink-2); }
.does { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; }
.acts { display: flex; align-items: center; gap: 4px; }
.off .text, .off .cond { color: var(--muted); }
.off .does .badge { background: var(--sunken); color: var(--muted); }
.live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
@media (max-width: 720px) {
  .rule { grid-template-columns: 26px minmax(0, 1fr) auto; padding-right: 12px; }
  .n { display: none; }
  .does { grid-column: 2; grid-row: 2; justify-content: flex-start; }
  .rule.fixed { grid-template-columns: minmax(0, 1fr); }
  .fixed .does { grid-column: 1; }
}
</style>
