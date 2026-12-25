<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, put } from "../../../../api";
import { settingsArea } from "../../../../lib/caps";
import { toast } from "../../../../store";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiSegmented from "../../../../ui/UiSegmented.vue";

/**
 * Agent 页 → 回答方式 → 风格和主题色（docs/v2/kernel/report-charts.md 第 4 节）：文档和消息各用哪种图表风格，
 * 两处共用一个主题色。点一下就存，下面两张是服务端用示例数据按现在的选择画的，和真发出去的同一套画法。
 */
type Style = "press" | "lark" | "soft";
type Look = { document: Style; message: Style; color: string };
type Choices = { styles: { id: Style; name: string; about: string; color: string }[]; colors: { id: string; name: string; shown: Record<Style, string> }[]; set: Look };
const choices = ref<Choices | null>(null);
const look = ref<Look>({ document: "press", message: "lark", color: "" });
const error = ref("");
const typed = ref("");
async function load() {
  error.value = "";
  try {
    choices.value = await get<Choices>("/api/charts");
    look.value = { ...choices.value.set };
    typed.value = look.value.color.startsWith("#") ? look.value.color : "";
  } catch (e) {
    error.value = (e as Error).message;
  }
}
onMounted(load);

const mayEdit = computed(() => settingsArea("assistant", "edit"));
const styles = computed(() => choices.value!.styles.map((s) => ({ value: s.id, label: s.name, title: s.about })));
const about = (id: Style) => choices.value!.styles.find((s) => s.id === id)!.about;
const places = [{ key: "document", label: "写进文档", hint: "周报、方案这类飞书文档里的图" }, { key: "message", label: "发在消息里", hint: "飞书卡片里的图表，和单独发的图片" }] as const;
const src = (key: "document" | "message") => `/api/charts/preview?${new URLSearchParams({ style: look.value[key], color: look.value.color })}`;

const saving = ref(false);
/** 选了就先换示例，再存；存的时候又换了别的，存完接着存最后选的那一份。 */
async function save(change: Partial<Look>) {
  look.value = { ...look.value, ...change };
  if (saving.value) return;
  saving.value = true;
  let kept = choices.value!.set;
  try {
    while (JSON.stringify(kept) !== JSON.stringify(look.value)) {
      const next = { ...look.value };
      // 局部保存会整块替换 `answers`：带上别的几项，不然会被清掉。
      const { config } = await get<{ config: { answers: object } }>("/api/settings");
      await put("/api/settings", { answers: { ...config.answers, charts: next } });
      kept = choices.value!.set = next;
    }
    toast("已保存，之后画的图按这个样子", "ok");
  } catch (e) {
    look.value = { ...kept };
    toast((e as Error).message, "error");
  } finally {
    saving.value = false;
  }
}
function saveTyped() {
  const v = typed.value.trim().toLowerCase(), hex = /^#?[0-9a-f]{6}$/.test(v) ? `#${v.replace("#", "")}` : null;
  if (!hex) return toast("色值写成 #1c5d99 这样：# 加六位", "error");
  typed.value = hex;
  if (hex !== look.value.color) void save({ color: hex });
}
function pick(color: string) {
  typed.value = "";
  if (color !== look.value.color) void save({ color });
}
</script>

<template>
  <div class="look">
    <header>
      <h2>图表的风格和主题色</h2>
      <p class="muted small">助手画图时没人另外指定，就按这里。要某一次换个样子，直接跟助手说“用报刊风格”“主题色用绿”。</p>
    </header>
    <p v-if="error" class="small error" role="alert">没读出来：{{ error }} <button type="button" class="btn sm" @click="load">重试</button></p>
    <Skeleton v-else-if="!choices" variant="lines" :rows="10" />
    <template v-else>
      <section class="field">
        <h3>主题色</h3>
        <div class="colors" role="radiogroup" aria-label="主题色">
          <button type="button" role="radio" class="color" :aria-checked="!look.color" :class="{ on: !look.color }" :disabled="!mayEdit" title="每种风格用自己的颜色" @click="pick('')">
            <span class="dots"><i v-for="p in places" :key="p.key" :style="{ background: choices.styles.find((s) => s.id === look[p.key])!.color }" /></span>跟着风格
          </button>
          <button v-for="c in choices.colors" :key="c.id" type="button" role="radio" class="color" :aria-checked="look.color === c.id" :class="{ on: look.color === c.id }" :disabled="!mayEdit" @click="pick(c.id)">
            <span class="dots"><i :style="{ background: c.shown[look.document] }" /></span>{{ c.name }}
          </button>
          <form class="own" @submit.prevent="saveTyped">
            <input v-model="typed" class="input sm" :class="{ on: look.color.startsWith('#') }" placeholder="#1c5d99" maxlength="7" aria-label="自己填一个色值" :disabled="!mayEdit" />
            <button type="submit" class="btn sm" :disabled="!mayEdit || !typed.trim() || saving">用这个</button>
          </form>
        </div>
        <p class="hint">同一张图里的浅色、阶段色和其他几组的颜色跟着它配，颜色太浅看不清线条时会自动用稍深的一档。</p>
      </section>
      <div class="places">
        <section v-for="p in places" :key="p.key" class="field" :aria-label="p.label">
          <h3>{{ p.label }}</h3>
          <p class="hint">{{ p.hint }}</p>
          <UiSegmented v-if="mayEdit" :model-value="look[p.key]" :options="styles" :aria-label="`${p.label}的图表风格`" @change="(v) => save({ [p.key]: v })" />
          <strong v-else class="small">{{ styles.find((s) => s.value === look[p.key])!.label }}</strong>
          <p class="hint">{{ about(look[p.key]) }}</p>
          <img :src="src(p.key)" :alt="`${p.label}的图表示例`" width="520" />
        </section>
      </div>
      <p v-if="!mayEdit" class="hint">能改设置的人可以换。</p>
    </template>
  </div>
</template>

<style scoped>
.look {
  display: grid;
  gap: 22px;
  align-content: start;
  padding: 20px 24px 40px;
  min-width: 0;
}
header p,
h2,
h3 {
  margin: 0;
}
header {
  display: grid;
  gap: 4px;
}
h2 {
  font-size: 18px;
}
h3 {
  font-size: 14px;
}
.field {
  display: grid;
  gap: 8px;
  align-content: start;
  justify-items: start;
  min-width: 0;
}
.hint {
  margin: 0;
  padding: 0;
  font-size: 12px;
  color: var(--muted);
}
.colors {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.color {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px 0 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--panel);
  color: var(--ink-2);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.color:hover:not(:disabled) {
  background: var(--hover);
}
.color.on {
  border-color: var(--accent);
  color: var(--ink);
  font-weight: 600;
}
.color:disabled {
  cursor: default;
}
.dots {
  display: inline-flex;
}
.dots i {
  width: 14px;
  height: 14px;
  border-radius: 50%;
}
.dots i + i {
  margin-left: -5px;
  box-shadow: 0 0 0 1.5px var(--panel);
}
.own {
  display: inline-flex;
  gap: 6px;
}
.own .input {
  width: 96px;
  height: 30px;
}
.own .input.on {
  border-color: var(--accent);
}
.places {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(380px, 100%), 1fr));
  gap: 28px 24px;
}
.places img {
  width: 100%;
  max-width: 520px;
  height: auto;
  margin-top: 4px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: #fff;
}
</style>
