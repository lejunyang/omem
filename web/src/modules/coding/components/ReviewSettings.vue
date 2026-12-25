<script setup lang="ts">
import { aiLine } from "../../agent/lib/model-names";
import { computed, onMounted, ref } from "vue";
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from "vue-router";
import { get, put } from "../../../api";
import Icon from "../../../ui/Icon.vue";
import HelpText from "../../../ui/HelpText.vue";
import RuleConditions, { type Condition } from "../../rules/components/RuleConditions.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import AiDefaults from "../../agent/components/AiDefaults.vue";
import { confirmDialog } from "../../../lib/dialog";
import { hasCap, hasPerm } from "../../../lib/caps";
import { toast } from "../../../store";

/**
 * Agent page → 评审 (docs/v2/loops/coding/review.md): how a change is reviewed and the review checks.
 * review-lead picks the checks for each change; a check is a built-in review role or an agent spec, and
 * its condition and words are hints review-lead gets. Everything is saved together (config.review).
 */
type Blocks = "blocker" | "major" | "minor";
type Pick = { profile: string; model?: string; effort?: string };
type Backend = { id: string; name?: string; installed: boolean; transport: string; model?: string; effort?: string };
type Check = { name: string; label: string; blocks: Blocks; when: Condition | null; guide: string; builtin: boolean; about: string; missing: boolean; ai: { profile: string; model?: string; effort?: string } | null };
type Sessions = "auto" | "two" | "separate";
type Settings = { rereviewAllEvery: number; codeRounds: number; rotation?: Pick[]; excludedModels?: string[]; crossFamily?: "off" | "prefer" | "require"; sessions?: Sessions; checks: Check[]; specs: { name: string; description: string }[] };

const route = useRoute();
const router = useRouter();
const editable = computed(() => hasCap("settings.assistant.edit"));
const loading = ref(true);
const saving = ref(false);
const dirty = ref(false);
const saved = ref<Settings | null>(null);
const checks = ref<Check[]>([]);
const rereviewAllEvery = ref(2);
// The models another look takes (review.rotation): a task-driven delegation's second look, and the
// rounds after the first of a delegation that goes by rounds.
const rotation = ref<Pick[]>([]);
const excludedModels = ref("");
const crossFamily = ref<"off" | "prefer" | "require">("prefer");
// Which checks share a session (review.sessions, src/loops/coding/review/sessions.ts).
const sessions = ref<Sessions>("auto");
const SESSION_HELP: Record<Sessions, string> = {
  auto: "内置的几项由一个会话一起看，每一项照样各交一份结论；改动很大或风险高时，负责人会分一部分给第二个会话同时看。",
  two: "两项以上就分给两个会话同时看。第二个会话用“换模型复审”列表里的模型，列表里放另一台设备的后端，两台机器就一起评审。",
  separate: "每一项各开一个会话。各看各的，用的 token 和时间也最多。",
};
const backends = ref<Backend[]>([]);
const options = ref<{ fields: Record<string, string>; descriptions: Record<string, string>; ops: string[] }>({ fields: {}, descriptions: {}, ops: [] });
const NUMERIC = ["change.lines", "change.codeLines", "change.files", "change.repos"];
const fieldOps = Object.fromEntries(NUMERIC.map((f) => [f, ["gte", "lte", "equals"]]));

const checkName = computed(() => (typeof route.query.check === "string" ? route.query.check : null));
const adding = computed(() => route.query.add === "1");
const rotating = computed(() => route.query.rotation === "1");
const overview = computed(() => !checkName.value && !adding.value && !rotating.value);
const check = computed(() => checks.value.find((c) => c.name === checkName.value) ?? null);
const aiText = (c: Check) => (c.ai ? aiLine(c.ai) : "没有可用的后端");

function reset(s: Settings) {
  saved.value = s;
  checks.value = JSON.parse(JSON.stringify(s.checks));
  rereviewAllEvery.value = s.rereviewAllEvery ?? 2;
  excludedModels.value = (s.excludedModels ?? []).join("\n");
  crossFamily.value = s.crossFamily ?? "prefer";
  sessions.value = s.sessions ?? "auto";
  rotation.value = JSON.parse(JSON.stringify(s.rotation ?? []));
  dirty.value = false;
}
async function load() {
  try {
    const [s, o, st] = await Promise.all([get<Settings>("/api/review-settings"), get<typeof options.value>("/api/review-options"), get<{ agents: Backend[] }>("/api/settings?section=assistant")]);
    options.value = o;
    backends.value = st.agents;
    reset(s);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    loading.value = false;
  }
}
onMounted(load);
const touch = () => (dirty.value = true);
const leave = async () => !dirty.value || (await confirmDialog("评审设置还没保存，放弃修改吗？", { okText: "放弃修改", danger: true }));
onBeforeRouteLeave(leave);
onBeforeRouteUpdate(async (to) => (to.query.tab === "review" ? true : leave()));
async function go(query: Record<string, string>) {
  await router.replace({ query: { tab: "review", ...query } });
}

async function save() {
  if (!editable.value) return;
  saving.value = true;
  try {
    const body = {
      rereviewAllEvery: rereviewAllEvery.value,
      crossFamily: crossFamily.value,
      sessions: sessions.value,
      excludedModels: excludedModels.value.split("\n").map(line => line.trim()).filter(Boolean),
      rotation: rotation.value.filter((p) => p.profile),
      checks: Object.fromEntries(checks.value.map((c) => [c.name, { label: c.label, blocks: c.blocks, when: c.when, guide: c.guide ?? "" }])),
    };
    await put("/api/review-settings", body);
    dirty.value = false;
    toast("评审设置已保存", "ok");
    reset(await get<Settings>("/api/review-settings"));
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    saving.value = false;
  }
}

// ---- checks ----------------------------------------------------------------------------
const pick = ref<string | null>(null);
const newLabel = ref("");
async function addCheck() {
  const spec = saved.value?.specs.find((s) => s.name === pick.value);
  if (!spec || !newLabel.value.trim()) return toast("选一个档案并写一个简称", "error");
  checks.value.push({ name: spec.name, label: newLabel.value.trim(), blocks: "major", when: null, guide: "", builtin: false, about: spec.description, missing: false, ai: null });
  touch();
  pick.value = null;
  newLabel.value = "";
  await go({ check: spec.name });
}
async function removeCheck() {
  const c = check.value;
  if (!c || c.builtin) return;
  if (!(await confirmDialog(`不再把 ${c.name} 用作评审项？`, { message: "档案本身保留，评审负责人以后不再派它。保存后生效。", okText: "移除", danger: true }))) return;
  checks.value = checks.value.filter((x) => x.name !== c.name);
  touch();
  void go({});
}
const profileLink = (c: Check) => (c.builtin ? { query: { tab: "agents", role: c.name } } : { query: { tab: "agents", name: c.name } });
const blockOptions = [{ value: "blocker", label: "阻断" }, { value: "major", label: "严重及以上" }, { value: "minor", label: "一般及以上" }];
const specOptions = computed(() => (saved.value?.specs ?? []).filter((s) => !checks.value.some((c) => c.name === s.name)).map((s) => ({ value: s.name as string | null, label: s.name, hint: s.description })));
</script>

<template>
  <div class="review">
    <aside class="list-col">
      <slot name="tabs" />
      <div class="items">
        <Skeleton v-if="loading" :rows="6" />
        <template v-else>
          <div class="group">评审方式</div>
          <button class="li" :class="{ on: overview }" @click="go({})">
            <span class="grow"><strong>评审负责人按改动定</strong><span class="muted small sub">默认只做功能评审，有具体理由才加别的</span></span>
          </button>

          <div class="group">评审项</div>
          <button v-for="c in checks" :key="c.name" class="li" :class="{ on: c.name === checkName }" @click="go({ check: c.name })">
            <span class="grow">
              <span class="row"><strong>{{ c.label }}</strong><span class="badge" :class="{ accent: !c.builtin, warn: c.missing }">{{ c.missing ? "档案不可用" : c.builtin ? "内置" : "专项" }}</span></span>
              <span class="muted small sub mono ellipsis">{{ c.name }} · {{ aiText(c) }}</span>
            </span>
          </button>
          <button v-if="editable" class="li add" :class="{ on: adding }" @click="go({ add: '1' })"><Icon name="plus" :size="14" />加专项评审</button>

          <div class="group">模型</div>
          <button class="li" :class="{ on: rotating }" @click="go({ rotation: '1' })">
            <span class="grow"><strong>换模型复审</strong><span class="muted small sub">{{ rotation.length ? `${rotation.length} 个模型` : "没有设置：复看与轮换停用" }}</span></span>
          </button>
        </template>
      </div>
      <div v-if="editable && dirty" class="savebar row">
        <span class="small">有未保存的修改</span><span class="spacer" />
        <button class="btn ghost sm" :disabled="saving" @click="saved && reset(saved)">撤销</button>
        <button class="btn primary sm" :disabled="saving" @click="save">保存</button>
      </div>
    </aside>

    <main class="detail">
      <fieldset v-if="check" :disabled="!editable" class="page">
        <header class="row dh">
          <h2>{{ check.label }}</h2>
          <span class="badge" :class="{ accent: !check.builtin }">{{ check.builtin ? "内置" : "专项" }}</span>
          <span class="muted small mono">{{ check.name }}</span>
          <span class="spacer" />
          <router-link v-if="hasPerm('agents.manage')" class="btn sm" :to="profileLink(check)">编辑提示词和默认 AI<Icon name="right" :size="13" /></router-link>
          <button v-if="editable" class="btn sm primary" :disabled="saving || !dirty" @click="save">保存</button>
        </header>
        <p v-if="check.about" class="muted about">{{ check.about }}</p>
        <p v-if="check.missing" class="err small">档案不存在或还是草稿，评审时会跳过这一项。</p>

        <section class="block">
          <div class="block-head"><h3>简称</h3><span class="muted small">显示在评审结论和进度卡片上</span></div>
          <input v-model="check.label" class="input short" maxlength="12" aria-label="简称" @input="touch" />
        </section>

        <section class="block">
          <div class="block-head"><h3>什么时候提醒负责人考虑它</h3><span class="muted small">只是提示，派不派由评审负责人看改动决定</span></div>
          <RuleConditions :disabled="!editable" v-model="check.when" :fields="options.fields" :ops="options.ops" :descriptions="options.descriptions" :bool-fields="['change.checksPassed']" :field-ops="fieldOps" @update:model-value="touch" />
          <label class="field"><span>也可以用一句话告诉负责人什么时候用它</span>
            <textarea v-model="check.guide" class="input" rows="2" maxlength="2000" placeholder="例如：改了数据库查询、循环里有网络或磁盘读写" @input="touch" /></label>
          <small class="muted">改动满足条件时，负责人会看到这项评审满足了你设的加入条件；这句话随评审项一起给它看。和改动无关时它可以不选，并写明理由。</small>
        </section>

        <section class="block">
          <div class="block-head"><h3>什么级别的问题要求再改一轮</h3></div>
          <UiSegmented v-model="check.blocks" size="sm" :options="blockOptions" aria-label="阻塞级别" @change="touch" />
          <small class="muted">低于这一级的问题列在结论里，不要求编码 Agent 再改。</small>
        </section>

        <section class="block">
          <div class="block-head"><h3>默认 AI</h3><span class="muted small">在档案页修改</span></div>
          <div class="row wrap small"><span class="badge mono">{{ aiText(check) }}</span><span class="muted">评审时只能用只读工具，不能写文件、发消息或交办，不论档案平时怎么设</span></div>
        </section>

        <div v-if="editable && !check.builtin" class="row"><button class="btn ghost sm danger" @click="removeCheck">不再用作评审项</button></div>
      </fieldset>

      <fieldset v-else-if="rotating" :disabled="!editable" class="page">
        <header class="row dh">
          <h2>换模型复审</h2>
          <span class="spacer" />
          <button v-if="editable" class="btn sm primary" :disabled="saving || !dirty" @click="save">保存</button>
        </header>
        <p class="muted about">评审要用另一个模型再看一遍时，从这里选模型。列表为空时不复看、不换模型；默认评审仍可从任务选型候选找别家的模型。</p>
        <section class="block stack">
          <div class="block-head"><h3>评审换模型</h3></div>
          <UiSegmented v-model="crossFamily" class="cross-family" :options="[{ value: 'off', label: '不管' }, { value: 'prefer', label: '尽量换成别家的模型' }, { value: 'require', label: '换不了就标出来' }]" aria-label="评审与编码的模型来源" @update:model-value="touch" />
          <HelpText>同一家的模型审自己写的代码，容易对同样的写法习惯视而不见。打开后，评审项默认用的模型和编码是同一家时，改用“评审换模型”列表或任务选型候选里第一个别家的；没有别家的可用时照常评审，并标出这一项不算独立评审。</HelpText>
        </section>
        <section class="block">
          <label class="field"><span>编码评审排除的模型</span>
            <textarea v-model="excludedModels" class="input" rows="2" placeholder="例如 opus，每行一个名称片段" @input="touch" /></label>
          <small class="muted">按模型名匹配，忽略大小写。启用后，评审和备用模型都须有明确名称。清空并保存即可恢复。</small>
        </section>
        <section class="block">
          <div class="block-head"><h3>用在哪里</h3></div>
          <ul class="uses small">
            <li><strong>按修改项推进的交办</strong>：每次阶段评审，评审负责人可以请另一个模型复看风险大的部分，和编码同时进行；它选用列表里和第一次评审不同的模型。</li>
            <li><strong>几个会话同时评审</strong>：第一个会话用评审项自己的模型，另外的依次用列表里的。可以选另一台设备的后端：它不用检出代码，经 omem 读这台机器上的，但跑不了测试。</li>
            <li><strong>按轮推进的交办</strong>：从第 2 轮起依次换用列表里的下一个；交办时或在运行页上可以关掉。</li>
          </ul>
        </section>
        <section class="block">
          <div class="block-head"><h3>模型</h3><span class="muted small">最多 12 个</span></div>
          <div class="rotation stack">
            <div v-for="(p, i) in rotation" :key="i" class="row wrap">
              <AiDefaults v-if="editable" :cached-only="!hasPerm('settings.manage')" :model-value="{ agent: p.profile, model: p.model, effort: p.effort }" :backends="backends.map((b) => ({ ...b, name: b.name || b.id }))" default-backend="" @update:model-value="(v) => { Object.assign(p, { profile: v.agent ?? '', model: v.model || undefined, effort: v.effort || undefined }); touch(); }" />
              <span v-else>{{ aiLine(p) }}</span>
              <button v-if="editable" class="btn ghost sm danger" @click="rotation.splice(i, 1); touch()">移除</button>
            </div>
            <div v-if="editable"><button class="btn sm" :disabled="rotation.length >= 12" @click="rotation.push({ profile: '' }); touch()">＋ 添加模型</button></div>
          </div>
        </section>
      </fieldset>

      <div v-else-if="editable && adding" class="page">
        <header class="row dh"><h2>加专项评审</h2></header>
        <p class="muted about">专项评审就是一个 Agent 档案：在档案里写清它只看什么（比如鉴权和越权、性能、数据迁移），这里把它挂成评审项，再写什么改动时提醒评审负责人考虑它。</p>
        <section class="block">
          <div class="block-head"><h3>用哪个档案</h3></div>
          <div class="row wrap">
            <UiSelect v-model="pick" width="260px" :options="specOptions" placeholder="选择 Agent 档案" aria-label="档案" />
            <input v-model="newLabel" class="input short" maxlength="12" placeholder="简称，如：安全" aria-label="简称" />
            <button class="btn primary sm" :disabled="!pick || !newLabel.trim()" @click="addCheck">加上</button>
          </div>
          <small v-if="hasPerm('agents.manage')" class="muted">没有合适的档案？<router-link :to="{ query: { tab: 'agents', new: '1' } }">新建 Agent 档案</router-link>，写好提示词后回到这里。</small>
        </section>
      </div>

      <fieldset v-else-if="!loading && overview" :disabled="!editable" class="page">
        <header class="row dh">
          <h2>评审负责人按改动定</h2>
          <span class="spacer" />
          <button v-if="editable" class="btn sm primary" :disabled="saving || !dirty" @click="save">保存</button>
        </header>
        <p class="muted about">交办编码做完一段，评审负责人先看改了什么，再定这次看哪些评审项、各看什么。要求修改的问题由负责人汇总后交给编码 Agent 再改一轮。</p>
        <section class="block">
          <div class="block-head"><h3>负责人怎么选</h3></div>
          <ul class="uses small">
            <li><strong>小改动只做功能评审</strong>：几处代码、依赖升级、文案、样式、测试这类，只看功能。</li>
            <li><strong>别的改动按角度选</strong>：说得出改动里哪些文件落在业务、架构、精简等角度上，就加那一项，并写明看什么。</li>
            <li><strong>你点名的一定加上</strong>：交办时说了要哪项评审，或在运行页“之后的评审”里选了的，负责人必须选上。</li>
            <li><strong>负责人没定下来时</strong>：只做功能评审，加上你点名的。</li>
          </ul>
          <small class="muted">每项评审的加入条件和说明在左边各评审项里写，负责人选的时候会看到。</small>
        </section>
        <section class="block stack">
          <div class="block-head"><h3>几个会话</h3></div>
          <UiSegmented v-model="sessions" class="cross-family" :options="[{ value: 'auto', label: '合在一起看' }, { value: 'two', label: '两个会话同时看' }, { value: 'separate', label: '每项各开一个' }]" aria-label="评审项怎么分会话" @update:model-value="touch" />
          <small class="muted">{{ SESSION_HELP[sessions] }}你自己加的专项评审，和你点名了 AI 的评审项，总是各开一个会话。</small>
        </section>
        <section class="block">
          <div class="block-head"><h3>几轮</h3></div>
          <label class="row opt"><span class="grow">每隔几轮全部评审项重审一次<span class="muted small sub">平时只复审修改碰到的评审项；防止漏掉新问题，隔几轮全部再看一次</span></span>
            <input v-model.number="rereviewAllEvery" class="input num" type="number" min="1" max="10" inputmode="numeric" aria-label="全部重审的间隔" @input="touch" /></label>
          <small class="muted">评审要求修改时最多自动再改 {{ saved?.codeRounds ?? 3 }} 轮，到上限后停下来等你决定；在<router-link :to="{ path: '/settings', query: { card: 'auto-advance' } }">设置 → 推进</router-link>里改。按修改项推进的交办用它自己的预算。</small>
        </section>
        <div v-if="editable" class="row wrap"><button class="btn ghost sm" @click="go({ add: '1' })">加专项评审</button></div>
      </fieldset>
    </main>
  </div>
</template>

<style scoped>
.cross-family { flex-wrap: wrap; }
.rotation { display: grid; gap: 8px; padding: 4px 0 10px; min-width: 0; }
.uses { margin: 0; padding-left: 18px; display: grid; gap: 6px; line-height: 1.6; }
.review { display: flex; height: 100%; }
.list-col { width: 300px; flex: none; border-right: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0; }
.items { overflow-y: auto; padding: 6px; flex: 1; }
.group { font-size: 11px; color: var(--muted); padding: 10px 10px 4px; letter-spacing: 0.04em; }
.li { display: flex; width: 100%; text-align: left; border: 0; background: none; padding: 8px 10px; border-radius: 8px; cursor: pointer; color: var(--ink); min-width: 0; gap: 8px; align-items: center; font: inherit; }
.li:hover { background: var(--hover); }
.li.on { background: var(--accent-soft); }
.li.add { color: var(--ink-2); font-size: 13px; }
.grow { flex: 1; min-width: 0; }
.sub { display: block; }
.savebar { padding: 10px 12px; border-top: 1px solid var(--line); background: var(--panel); }
.detail { flex: 1; min-width: 0; overflow-y: auto; }
.page { max-width: 880px; padding: 16px 24px 48px; display: grid; gap: 14px; margin: 0; }
fieldset.page { border: 0; min-width: 0; }
.dh { gap: 10px; flex-wrap: wrap; }
.dh h2 { font-size: 18px; font-weight: 650; }
.about { margin: 0; }
.err { color: var(--danger); margin: 0; }
.block { border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; display: grid; gap: 10px; min-width: 0; }
.block-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.block-head h3 { margin: 0; font-size: 14px; }
.block > p { margin: 0; }
.block :deep(.ui-seg) { justify-self: start; }
.opt { gap: 12px; }
.num { width: 72px; }
.short { max-width: 200px; }
@media (max-width: 760px) {
  .review { flex-direction: column; }
  .list-col { width: 100%; max-height: 40vh; border-right: 0; border-bottom: 1px solid var(--line); }
  .page { padding: 12px 16px 32px; }
}
</style>
