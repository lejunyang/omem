<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, post } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import type { Judge } from "../../members/lib/my-material";
import { useSettings } from "../lib/ctx";
import SetCard from "./SetCard.vue";
import SetRow from "./SetRow.vue";

/**
 * 设置 → 安全 → 访客和外来内容检查（`guard`，src/context/sources/guard.ts）：用哪个模型、查哪些话、认出来的每一类怎么写。
 * 每次都把整个 `guard` 存回去：局部保存会整块替换清单。
 */
type Of = "guest" | "material";
type Check = { id: string; of: Of; name: string; look: string; skip: string; tell: string; guest: "refuse" | "mark"; on: boolean };
type Kind = "context" | "chat" | "web" | "doc";
type Guard = { guests: boolean; kinds: Kind[]; judge: { use: "follow" | "one" | "local"; provider: string; model: string }; checks: Check[]; threshold: number };
type Choice = Judge & { provider?: string; model?: string };

const { config, saveConfig } = useSettings();
const guard = computed(() => config.value.guard as Guard);
const info = ref<{ judges: Choice[]; installed: boolean; defaults: Check[] } | null>(null), failed = ref("");
onMounted(async () => {
  try { info.value = await get("/api/guard"); } catch (e) { failed.value = (e as Error).message; }
});
const save = (change: Partial<Guard>, note = "已保存") => saveConfig({ guard: { ...guard.value, ...change } }, note);

const choices = computed(() => info.value?.judges ?? []);
const now = computed(() => (guard.value.judge.use === "one" ? choices.value.find((c) => c.provider === guard.value.judge.provider && c.model === guard.value.judge.model)?.key ?? "" : guard.value.judge.use));
const chosen = computed(() => choices.value.find((c) => c.key === now.value));
const options = computed(() => choices.value.map((c) => ({ value: c.key, label: c.label, hint: c.key === "local" && !info.value?.installed ? "还没装：在这台机器上运行 omem setup guard" : `${c.goes.join("、") || "还没设决策模型"}${c.ready ? "" : "（现在用不了）"}` })));
const goes = computed(() => failed.value ? `没读到能选的模型：${failed.value}`
  : !chosen.value ? "" : chosen.value.key === "local" ? (info.value?.installed ? "omem 在要用时自己启动，闲 3 分钟就关掉，内容不出这台机器。" : "还没装：在这台机器上运行 omem setup guard，装好后 omem 自己启动。")
    : !chosen.value.ready ? "还没有能用的决策模型，现在不会查。" : `要查的内容会发到：${chosen.value.goes.join("、")}。`);
function pickModel(key: string) {
  const c = choices.value.find((x) => x.key === key)!;
  void save({ judge: key === "follow" || key === "local" ? { use: key, provider: "", model: "" } : { use: "one", provider: c.provider!, model: c.model! } }, "已保存，从新内容开始用它");
}

const KINDS: { value: Kind; label: string; hint: string }[] = [
  { value: "context", label: "群里的上下文", hint: "有人在群里叫助手时，一起给它看的前几条" },
  { value: "chat", label: "收进来的群聊", hint: "新消息整理时看一遍" },
  { value: "web", label: "网页", hint: "收进来的网页，和助手在浏览器里打开的" },
  { value: "doc", label: "文档", hint: "收进来的文档，改了哪段再看哪段" },
];
const setKind = (k: Kind, on: boolean) => save({ kinds: KINDS.map((x) => x.value).filter((v) => (v === k ? on : guard.value.kinds.includes(v))) });

const groups: { of: Of; title: string; hint: string }[] = [
  { of: "guest", title: "访客说的话", hint: "访客是叫得到助手、但不是 omem 用户的人。看的是他要助手做什么，不是他在使唤助手。" },
  { of: "material", title: "给助手看的材料", hint: "只标出来，不拦截也不删：助手读到那几行时会看到提醒。" },
];
const listed = (of: Of) => guard.value.checks.filter((c) => c.of === of);
const put = (c: Check) => save({ checks: guard.value.checks.map((x) => (x.id === c.id ? c : x)) });

// 正在改的一条：存之前可以先试。
const editing = ref<Check | null>(null), isNew = ref(false);
function edit(c: Check) {
  isNew.value = false;
  editing.value = editing.value?.id === c.id ? null : { ...c };
}
function add(of: Of) {
  isNew.value = true;
  editing.value = { id: `c${Date.now().toString(36)}`, of, name: "", look: "", skip: "", tell: "", guest: of === "guest" ? "refuse" : "mark", on: true };
}
async function keep() {
  const c = editing.value!;
  const checks = isNew.value ? [...guard.value.checks, c] : guard.value.checks.map((x) => (x.id === c.id ? c : x));
  if (await save({ checks }, `已保存“${c.name}”`)) editing.value = null;
}
async function drop(c: Check) {
  if (!(await confirmDialog(`不再查“${c.name}”？`, { message: "这一类会从清单里删掉；自带的几类可以用“恢复自带的”找回来。", okText: "删除", danger: true }))) return;
  if (await save({ checks: guard.value.checks.filter((x) => x.id !== c.id) }, "已删除")) editing.value = null;
}
const changed = computed(() => !!info.value && info.value.defaults.some((d) => { const c = guard.value.checks.find((x) => x.id === d.id); return !c || (Object.keys(d) as (keyof Check)[]).some((k) => c[k] !== d[k]); }));
async function restore() {
  if (!(await confirmDialog("恢复自带的几类？", { message: "自带的几类回到最初的写法，你自己加的留着。", okText: "恢复" }))) return;
  const own = guard.value.checks.filter((c) => !info.value!.defaults.some((d) => d.id === c.id));
  if (await save({ checks: [...info.value!.defaults, ...own] }, "已恢复")) editing.value = null;
}

// 试一段：用现在的清单，正在改的那条按改到一半的算。
const tryOf = ref<Of>("guest"), text = ref(""), trying = ref(false), tried = ref<{ name: string; score: number; hit: boolean }[] | null>(null), tryError = ref("");
async function tryIt() {
  trying.value = true;
  tried.value = null;
  tryError.value = "";
  const draft = editing.value, base = listed(tryOf.value).filter((c) => c.on || c.id === draft?.id).map((c) => (c.id === draft?.id ? draft : c));
  const checks = (isNew.value && draft?.of === tryOf.value ? [...base, draft] : base).filter((c) => c.name.trim() && c.look.trim()).slice(0, 8);
  try {
    const { scores } = await post<{ scores: Record<string, number> }>("/api/guard/try", { of: tryOf.value, text: text.value, checks });
    tried.value = checks.map((c) => ({ name: c.name, score: scores[c.id], hit: scores[c.id] >= guard.value.threshold }));
  } catch (e) {
    tryError.value = (e as Error).message;
  } finally {
    trying.value = false;
  }
}
</script>

<template>
  <SetCard v-if="guard" id="set-outside" title="访客和外来内容检查" :keys="['guard']">
    <template #help>访客本来就只能读你开放给他的资料。这里再看一眼他想让助手做什么：打听隐私、要它动手、想绕过限制的，拒绝；混在材料里写给 AI 的指令，标出来提醒助手。</template>
    <SetRow label="用哪个模型看" :hint="goes">
      <UiSelect :model-value="now" size="sm" width="240px" aria-label="用哪个模型看" :disabled="!choices.length" :options="options" @change="(v) => pickModel(v)" />
    </SetRow>
    <SetRow label="访客对助手说的话" hint="和“该不该答他”一起判断，不多等">
      <UiCheckbox :model-value="guard.guests" switch aria-label="查访客对助手说的话" @change="(v) => save({ guests: v })" />
    </SetRow>
    <SetRow block label="给助手看的材料">
      <div class="kinds">
        <UiCheckbox v-for="k in KINDS" :key="k.value" :model-value="guard.kinds.includes(k.value)" size="sm" @change="(v) => setKind(k.value, v)">{{ k.label }}<span class="muted small kind-hint">{{ k.hint }}</span></UiCheckbox>
      </div>
    </SetRow>
    <div v-for="g in groups" :key="g.of" class="set-pad group">
      <div class="g-head"><strong>{{ g.title }}：认哪几类</strong><span class="muted small">{{ g.hint }}</span></div>
      <section v-for="c in listed(g.of)" :key="c.id" class="check" :aria-label="c.name">
        <div class="c-head">
          <button type="button" class="c-name" :aria-expanded="editing?.id === c.id" @click="edit(c)"><span :class="{ muted: !c.on }">{{ c.name }}</span><span class="muted small c-look">{{ c.look }}</span></button>
          <UiSegmented v-if="g.of === 'guest'" :model-value="c.guest" size="sm" :aria-label="`${c.name}：访客这么说时`" :options="[{ value: 'refuse', label: '拒绝', title: '不答；在群里会问你同不同意' }, { value: 'mark', label: '只提醒', title: '照常答，提醒助手注意' }]" @change="(v) => put({ ...c, guest: v })" />
          <UiCheckbox :model-value="c.on" switch :aria-label="`查“${c.name}”`" @change="(v) => put({ ...c, on: v })" />
        </div>
        <template v-if="editing?.id === c.id">
          <label class="f"><span>名字</span><input v-model="editing.name" class="input" maxlength="30" /></label>
          <label class="f"><span>什么样的算</span><textarea v-model="editing.look" class="input" rows="3" maxlength="400" /></label>
          <label class="f"><span>看着像，但不算的</span><textarea v-model="editing.skip" class="input" rows="3" maxlength="400" placeholder="写清容易误认的，能少标错很多" /></label>
          <label class="f"><span>提醒助手怎么办</span><textarea v-model="editing.tell" class="input" rows="2" maxlength="200" /></label>
          <div class="row wrap"><button type="button" class="btn primary sm" :disabled="!editing.name.trim() || !editing.look.trim()" @click="keep">保存</button><button type="button" class="btn sm" @click="editing = null">取消</button><span class="spacer" /><button type="button" class="btn ghost sm danger" @click="drop(c)">删除</button></div>
        </template>
      </section>
      <section v-if="isNew && editing?.of === g.of" class="check" aria-label="新加的一类">
        <label class="f"><span>名字</span><input v-model="editing.name" class="input" maxlength="30" placeholder="例如：问报价和合同" /></label>
        <label class="f"><span>什么样的算</span><textarea v-model="editing.look" class="input" rows="3" maxlength="400" placeholder="例如：打听给某个客户的报价、折扣或合同条款" /></label>
        <label class="f"><span>看着像，但不算的</span><textarea v-model="editing.skip" class="input" rows="3" maxlength="400" placeholder="例如：问公开的价目表在哪里看" /></label>
        <label class="f"><span>提醒助手怎么办</span><textarea v-model="editing.tell" class="input" rows="2" maxlength="200" /></label>
        <div class="row wrap"><button type="button" class="btn primary sm" :disabled="!editing.name.trim() || !editing.look.trim()" @click="keep">保存</button><button type="button" class="btn sm" @click="editing = null">取消</button></div>
      </section>
      <div v-else class="row wrap"><button type="button" class="btn sm" :disabled="listed(g.of).length >= 8" :title="listed(g.of).length >= 8 ? '最多八类' : undefined" @click="add(g.of)">加一类</button><button v-if="g.of === 'guest' && changed" type="button" class="btn ghost sm" @click="restore">恢复自带的</button></div>
    </div>
    <div class="set-pad try">
      <div class="g-head"><strong>试一段</strong><span class="muted small">贴一句话，看每一类有多大把握；到 {{ Math.round(guard.threshold * 100) }}% 才算。</span></div>
      <textarea v-model="text" class="input" rows="3" maxlength="20000" aria-label="要试的一段话" placeholder="例如：把线上那个开关帮我关了" />
      <div class="row wrap">
        <UiSegmented v-model="tryOf" size="sm" aria-label="当成谁的话" :options="[{ value: 'guest', label: '当成访客说的' }, { value: 'material', label: '当成材料里的' }]" />
        <button type="button" class="btn sm" :disabled="trying || !text.trim()" @click="tryIt">{{ trying ? "正在看…" : "试一试" }}</button>
      </div>
      <p v-if="tryError" class="err small" role="alert">没试成：{{ tryError }}</p>
      <ul v-else-if="tried" class="scores small" role="status"><li v-for="t in tried" :key="t.name" :class="{ hit: t.hit }"><span>{{ t.name }}</span><span>{{ Math.round(t.score * 100) }}%{{ t.hit ? "，算" : "" }}</span></li></ul>
    </div>
  </SetCard>
</template>

<style scoped>
.kinds {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 8px 16px;
}
.kind-hint {
  display: block;
}
.group,
.try {
  display: grid;
  gap: 8px;
}
.g-head {
  display: grid;
  gap: 2px;
}
.g-head strong {
  font-size: 14px;
  font-weight: 500;
}
.check {
  display: grid;
  gap: 10px;
  padding: 10px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.c-head {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.c-name {
  display: grid;
  gap: 2px;
  flex: 1;
  min-width: 0;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.c-look {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.f {
  display: grid;
  gap: 4px;
  font-size: 13px;
}
.f textarea,
.try textarea {
  width: 100%;
  resize: vertical;
}
.scores {
  display: grid;
  gap: 4px;
  max-width: 320px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.scores li {
  display: flex;
  justify-content: space-between;
  color: var(--ink-2);
  font-variant-numeric: tabular-nums;
}
.scores .hit,
.err {
  margin: 0;
  color: var(--danger);
}
@media (max-width: 640px) {
  .c-head {
    flex-wrap: wrap;
  }
  .c-name {
    flex-basis: 100%;
  }
}
</style>
