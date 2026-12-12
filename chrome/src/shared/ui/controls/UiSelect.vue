<script setup lang="ts" generic="V extends string | number | null">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import type { IconName } from "../icons/icons";
import { edgeIndex, filterOptions, fitLeft, moveIndex, placePopover, type PopoverPlace, type SelectOption, typeaheadIndex } from "../keys";
import UiIcon from "../icons/UiIcon.vue";

/**
 * 下拉（照 omem 网页 components/UiSelect）：一个按钮，点开是 Teleport 到 body 的列表。
 * - 键盘：↑/↓/Enter/空格 打开；打开后 ↑/↓ 移动（跳过不能选的）、Home/End、Enter 选、Esc 关并把焦点还给按钮、Tab 关；
 *   没有筛选框时直接打字跳到名字以它开头的那项。焦点一直在按钮（或筛选框）上，用 aria-activedescendant 指当前项。
 * - 选项多于 searchAt 个时顶上出筛选框。
 * - variant：box 带框（md 30px / sm 26px）；inline 没有框，强调色的字加箭头，放在一句话里（“发到 退款改造”）。
 * - 没有选项时按钮置灰、显示 emptyText，不会是一个空框。
 * - 弹层宽度至少和按钮一样，夹在视口里（keys.ts placePopover），320 宽的侧边栏里不溢出。
 */
defineOptions({ inheritAttrs: false });
const props = withDefaults(
  defineProps<{
    modelValue: V;
    options: SelectOption<V>[];
    placeholder?: string;
    emptyText?: string;
    size?: "md" | "sm";
    variant?: "box" | "inline";
    disabled?: boolean;
    ariaLabel: string;
    icon?: IconName;
    /** 选项至少这么多时出筛选框 */
    searchAt?: number;
  }>(),
  { size: "md", variant: "box", placeholder: "请选择", emptyText: "没有可选的", searchAt: 12 }
);
const emit = defineEmits<{ "update:modelValue": [value: V]; change: [value: V]; open: [] }>();

const open = ref(false);
const active = ref(-1);
const filter = ref("");
const trigger = ref<HTMLButtonElement | null>(null);
const pop = ref<HTMLElement | null>(null);
const search = ref<HTMLInputElement | null>(null);
const place = ref<PopoverPlace>({ top: 0, left: 0, width: 0, up: false, maxHeight: 280 });
const uid = `ui-sel-${Math.random().toString(36).slice(2, 9)}`;

const selected = computed(() => props.options.find((o) => o.value === props.modelValue) ?? null);
const empty = computed(() => !props.options.length);
const isDisabled = computed(() => props.disabled || empty.value);
const searchable = computed(() => props.options.length >= props.searchAt);
const shown = computed(() => filterOptions(props.options, filter.value));
const disabledFlags = computed(() => shown.value.map((o) => !!o.disabled));

function measure(): void {
  const rect = trigger.value?.getBoundingClientRect();
  if (rect) place.value = placePopover(rect, { width: window.innerWidth, height: window.innerHeight }, props.variant === "inline" ? 200 : 180);
  void nextTick(fit);
}

/** 选项比按钮宽时弹层按内容撑开：画出来以后按实际宽度再把左边夹回视口里。 */
function fit(): void {
  const width = pop.value?.offsetWidth;
  if (width) place.value = { ...place.value, left: fitLeft(place.value.left, width, window.innerWidth) };
}

async function show(): Promise<void> {
  if (isDisabled.value || open.value) return;
  emit("open");
  filter.value = "";
  measure();
  open.value = true;
  const current = shown.value.findIndex((o) => o.value === props.modelValue);
  active.value = current >= 0 ? current : edgeIndex(disabledFlags.value, "first");
  await nextTick();
  fit();
  search.value?.focus();
  scrollActive();
}

function hide(refocus: boolean): void {
  if (!open.value) return;
  open.value = false;
  if (refocus) trigger.value?.focus();
}

function choose(option: SelectOption<V> | undefined): void {
  if (!option || option.disabled) return;
  if (option.value !== props.modelValue) {
    emit("update:modelValue", option.value);
    emit("change", option.value);
  }
  hide(true);
}

function scrollActive(): void {
  void nextTick(() => pop.value?.querySelector<HTMLElement>(`[data-i="${active.value}"]`)?.scrollIntoView({ block: "nearest" }));
}

let typed = "";
let typedAt = 0;
function onKey(event: KeyboardEvent): void {
  if (isDisabled.value) return;
  if (!open.value) {
    if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
      event.preventDefault();
      void show();
    }
    return;
  }
  if (event.key === "Escape") {
    // 列表开着时 Esc 只关列表，不让外面的对话框、单子跟着关
    event.preventDefault();
    event.stopPropagation();
    hide(true);
  } else if (event.key === "Tab") hide(false);
  else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    active.value = moveIndex(disabledFlags.value, active.value, event.key === "ArrowDown" ? 1 : -1);
    scrollActive();
  } else if (event.key === "Home" || event.key === "End") {
    event.preventDefault();
    active.value = edgeIndex(disabledFlags.value, event.key === "Home" ? "first" : "last");
    scrollActive();
  } else if (event.key === "Enter" || (event.key === " " && !searchable.value)) {
    event.preventDefault();
    choose(shown.value[active.value]);
  } else if (!searchable.value && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const at = Date.now();
    typed = at - typedAt > 700 ? event.key : typed + event.key;
    typedAt = at;
    const index = typeaheadIndex(shown.value, typed);
    if (index >= 0) {
      active.value = index;
      scrollActive();
    }
  }
}

function onDocDown(event: MouseEvent): void {
  const target = event.target as Node;
  if (!trigger.value?.contains(target) && !pop.value?.contains(target)) hide(false);
}
const onWindowChange = () => open.value && measure();
function listen(on: boolean): void {
  const method = on ? "addEventListener" : "removeEventListener";
  document[method]("mousedown", onDocDown as EventListener, true);
  window[method]("resize", onWindowChange);
  window[method]("scroll", onWindowChange, true);
}
watch(open, listen);
watch(filter, () => (active.value = edgeIndex(disabledFlags.value, "first")));
onBeforeUnmount(() => listen(false));
defineExpose({ focus: () => trigger.value?.focus() });
</script>

<template>
  <button
    ref="trigger"
    v-bind="$attrs"
    type="button"
    class="ui-select"
    :class="[`is-${props.variant}`, `is-${props.size}`, { 'is-open': open, 'is-empty': !selected }]"
    role="combobox"
    aria-haspopup="listbox"
    :aria-expanded="open"
    :aria-controls="uid"
    :aria-label="props.ariaLabel"
    :aria-activedescendant="open && active >= 0 && !searchable ? `${uid}-${active}` : undefined"
    :disabled="isDisabled"
    @click="open ? hide(true) : show()"
    @keydown="onKey"
  >
    <UiIcon v-if="props.icon" :name="props.icon" size="sm" class="ui-select-lead" />
    <span class="ui-select-value" :title="selected?.label">
      <template v-if="selected">{{ selected.label }}<small v-if="selected.hint">{{ selected.hint }}</small></template>
      <template v-else>{{ empty ? props.emptyText : props.placeholder }}</template>
    </span>
    <UiIcon name="chev" :size="props.variant === 'inline' ? 'xs' : 'sm'" class="ui-select-chev" />
  </button>
  <Teleport to="body">
    <div
      v-if="open"
      ref="pop"
      class="ui-select-pop"
      :class="{ 'is-up': place.up }"
      :style="{ top: `${place.top}px`, left: `${place.left}px`, minWidth: `${place.width}px`, maxWidth: `calc(100vw - 16px)`, maxHeight: `${place.maxHeight}px` }"
      @keydown="onKey"
    >
      <div v-if="searchable" class="ui-select-filter">
        <UiIcon name="search" size="sm" />
        <input
          ref="search"
          v-model="filter"
          placeholder="筛选"
          role="combobox"
          aria-autocomplete="list"
          :aria-controls="uid"
          :aria-expanded="true"
          :aria-label="`筛选${props.ariaLabel}`"
          :aria-activedescendant="active >= 0 ? `${uid}-${active}` : undefined"
        />
      </div>
      <ul :id="uid" role="listbox" :aria-label="props.ariaLabel">
        <template v-for="(option, index) in shown" :key="String(option.value)">
          <li v-if="option.group && option.group !== shown[index - 1]?.group" class="ui-select-group" role="presentation">{{ option.group }}</li>
          <li
            :id="`${uid}-${index}`"
            :data-i="index"
            role="option"
            class="ui-select-opt"
            :class="{ 'is-active': index === active, 'is-on': option.value === props.modelValue, 'is-disabled': option.disabled }"
            :aria-selected="option.value === props.modelValue"
            :aria-disabled="option.disabled || undefined"
            @mousemove="active = index"
            @mousedown.prevent
            @click="choose(option)"
          >
            <UiIcon name="check" size="sm" class="ui-select-tick" />
            <span class="ui-select-label">{{ option.label }}</span>
            <span v-if="option.hint" class="ui-select-hint">{{ option.hint }}</span>
          </li>
        </template>
        <li v-if="!shown.length" class="ui-select-none" role="presentation">没有对得上的</li>
      </ul>
    </div>
  </Teleport>
</template>

<style>
.ui-select {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 0 8px 0 10px;
  color: var(--ink);
  font: inherit;
  font-size: 13px;
  text-align: left;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  background: var(--panel);
  cursor: pointer;
}
.ui-select.is-sm {
  height: 26px;
  padding: 0 6px 0 8px;
  font-size: 12.5px;
  border-radius: 7px;
}
.ui-select:hover:not(:disabled) {
  background-image: linear-gradient(var(--hover), var(--hover));
}
.ui-select:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.ui-select.is-empty .ui-select-value {
  color: var(--muted);
}
.ui-select-lead {
  color: var(--muted);
}
.ui-select-value {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ui-select-value small {
  margin-left: 4px;
  color: var(--muted);
  font-size: inherit;
}
.ui-select-chev {
  flex: none;
  color: var(--muted);
}
.ui-select.is-open {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.ui-select.is-open .ui-select-chev {
  transform: rotate(180deg);
}
.ui-select.is-inline {
  gap: 2px;
  width: auto;
  max-width: 100%;
  height: auto;
  padding: 1px 3px 1px 4px;
  color: var(--accent);
  border: 0;
  border-radius: 5px;
  background: transparent;
}
.ui-select.is-inline .ui-select-chev {
  color: inherit;
}
.ui-select.is-inline:hover:not(:disabled) {
  background: var(--hover);
}
.ui-select.is-inline.is-open {
  box-shadow: none;
  background: var(--hover);
}
.ui-select.is-inline:disabled {
  color: var(--muted);
}
.ui-select-pop {
  position: fixed;
  z-index: 50;
  display: flex;
  flex-direction: column;
  padding: 4px;
  overflow: hidden;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  box-shadow: var(--shadow-lg);
}
.ui-select-pop.is-up {
  transform: translateY(-100%);
}
.ui-select-filter {
  display: flex;
  flex: none;
  gap: 6px;
  align-items: center;
  margin-bottom: 4px;
  padding: 3px 7px 6px;
  color: var(--muted);
  border-bottom: 1px solid var(--line);
}
.ui-select-filter input {
  flex: 1;
  min-width: 0;
  padding: 0;
  color: var(--ink);
  border: 0;
  outline: none;
  background: none;
}
.ui-select-pop ul {
  min-height: 0;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  list-style: none;
}
.ui-select-opt {
  display: flex;
  gap: 7px;
  align-items: center;
  min-width: 0;
  padding: 5px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.ui-select-opt.is-active {
  background: var(--hover);
}
.ui-select-opt.is-on {
  color: var(--accent);
  font-weight: 550;
}
.ui-select-opt.is-disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ui-select-tick {
  color: var(--accent);
}
.ui-select-opt:not(.is-on) .ui-select-tick {
  visibility: hidden;
}
.ui-select-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ui-select-hint {
  flex: none;
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 400;
}
.ui-select-group {
  padding: 6px 8px 2px;
  color: var(--muted);
  font-size: 11px;
  letter-spacing: 0.03em;
}
.ui-select-none {
  padding: 6px 8px;
  color: var(--muted);
  font-size: 12px;
}
</style>
