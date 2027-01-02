<script setup lang="ts">
import { featureOn, hostOwner } from "../../../lib/caps";
import { computed, ref, watch } from "vue";
import { aiLine } from "../../agent/lib/model-names";
import { intIn, useBackends, useSettings, type ModelSource } from "../lib/ctx";
import AsksBackfillSettings from "../../search/components/AsksBackfillSettings.vue";
import DistillLimitsSettings from "../../writing/components/DistillLimitsSettings.vue";
import EmbeddingSettings from "../../search/components/EmbeddingSettings.vue";
import HelpText from "../../../ui/HelpText.vue";
import Icon from "../../../ui/Icon.vue";
import RerankSettings from "../../search/components/RerankSettings.vue";
import SearchPlanEntry from "../../search/components/SearchPlanEntry.vue";
import SearchProviders from "../../search/components/SearchProviders.vue";
import SetCard from "../components/SetCard.vue";
import ScheduleExtras from "../components/ScheduleExtras.vue";
import SetGate from "../components/SetGate.vue";
import SetRow from "../components/SetRow.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/** 设置 → 知识 → 检索与记忆: vectors, reranking, memories brought into a conversation, and checking what gets written as memory. */
const { config, profiles, rerank, saveConfig } = useSettings();
const { profileOptions, probes, scoped, effortsOf, modelOptionsFor, loadProbes } = useBackends(profiles);
watch(() => profiles.value.length, (n) => { if (n) void loadProbes(); }, { immediate: true });

/** Where a local model comes from, in the owner's words (search/local-models.ts: osdk first, then its own download). */
function sourceLine(s: ModelSource | null | undefined) {
  if (!s) return "";
  const size = s.size ? `（${s.size}）` : "";
  if (s.via === "local") return `从本地目录加载：${s.path}`;
  if (s.via === "osdk") return `由 osdk 下载并锁定版本，离线加载：${s.path}`;
  if (s.syncing) return `osdk 正在下载模型${size}，下完自动改用它。${s.cached ? "这期间先用以前自己下载的那份。" : "下完之前这项功能不生效。"}`;
  if (s.error) return `osdk 没能下载（${s.error}），改为自己从 Hugging Face 下载${s.cached ? "，已经下好" : size}。十分钟后再试 osdk。`;
  if (!s.osdk) return `这台机器没有 osdk：模型在第一次使用时自己从 Hugging Face 下载${s.cached ? "，已经下好" : size}，放在依赖目录的缓存里，不锁定版本，重装依赖后要重新下载。`;
  if (!s.known) return `这个模型不在 omem 交给 osdk 管理的清单里：第一次使用时自己从 Hugging Face 下载${s.cached ? "，已经下好" : ""}。`;
  return `有 osdk：下一次用到时由 osdk 下载并锁定版本${size}${s.cached ? "；这之前先用以前自己下载的那份" : ""}。`;
}
function saveRerank(patch: Record<string, unknown>, note = "已保存重排设置") {
  void saveConfig({ rerank: { ...config.value.rerank, ...patch } }, note);
}
/** How automatic recall has fared with the reranker's three seconds since the service started (memory/passive.ts). */
const rerankMissed = computed(() => {
  const p = rerank.value?.passive;
  if (!p?.turns) return "";
  return `。服务启动后查过 ${p.turns} 次，${p.partial || p.missed ? `${p.partial} 次只排完一部分，${p.missed} 次一条都没来得及排` : "都排完了"}`;
});
/** Scores from a cloud API or a plugin are on their own scale: their gate is set apart (memory/passive.ts). */
function setOtherThreshold(e: Event) {
  const raw = (e.target as HTMLInputElement).value.trim();
  const n = Number(raw);
  const { pluginPassiveThreshold: _old, ...rest } = config.value.rerank;
  if (!raw) return void saveConfig({ rerank: rest }, "改回按相似度门槛");
  if (Number.isFinite(n)) void saveConfig({ rerank: { ...rest, pluginPassiveThreshold: n } }, "已保存重排门槛");
}
/** What a conversation opens with (context/search/opening), and past use as a route of search (context/search/uses): the whole `search` object, a PUT replaces it. */
function saveSearch(patch: Record<string, unknown>) {
  void saveConfig({ search: { ...config.value.search, ...patch } }, "已保存检索设置");
}
const saveOpening = (patch: Record<string, unknown>) => saveSearch({ opening: { ...config.value.search.opening, ...patch } });
function savePassive(patch: Record<string, unknown>) {
  const memory = config.value.memory;
  void saveConfig({ memory: { ...memory, passive: { ...memory.passive, ...patch } } }, "已保存相关记忆设置");
}
/** What a run is told at its start (runner.ts taskLessons, agents/skill-suggest.ts) and whether its texts are kept (agents/prompt-log.ts). */
const num = (e: Event, min: number, max: number, fallback: number) => {
  const n = Number((e.target as HTMLInputElement).value);
  return Number.isFinite(n) && (e.target as HTMLInputElement).value.trim() ? Math.max(min, Math.min(max, n)) : fallback;
};
function saveLessonFloor(e: Event) {
  void saveConfig({ memory: { ...config.value.memory, lessonFloor: num(e, 0, 0.9, 0.55) } }, "已保存经验的相似度门槛");
}
function saveSkillSuggest(patch: Record<string, unknown>) {
  void saveConfig({ agents: { skillSuggest: { ...config.value.agents.skillSuggest, ...patch } } }, "已保存技能说明的设置");
}
/** 提示该提给团队的个人技能 (src/context/skills/skill-promote.ts): the nightly look, how much use counts and how alike is alike. */
function saveSkillPromote(patch: Record<string, unknown>) {
  void saveConfig({ agents: { skillPromote: { ...config.value.agents.skillPromote, ...patch } } }, "已保存个人技能的提示设置");
}
function savePromptLog(patch: Record<string, unknown>) {
  void saveConfig({ agents: { promptLog: { ...config.value.agents.promptLog, ...patch } } }, "已保存提示词原文的设置");
}
function saveReview(patch: Record<string, unknown>) {
  const memory = config.value.memory;
  void saveConfig({ memory: { ...memory, review: { ...memory.review, ...patch } } }, "已保存记忆复核设置");
}
/** How designs, review findings and chats' findings keep the code they cite (docs/v2/context/cite-anchors.md §9): the whole `citations` object, a PUT replaces it. */
function saveCodeSnapshot(v: "text" | "git") {
  void saveConfig({ citations: { ...config.value.citations, codeSnapshot: v } }, v === "git" ? "代码引用改为记 Git 引用" : "代码引用改为存原文");
}
const CODE_SNAPSHOT_OPTIONS = [
  { value: "text" as const, label: "存原文", title: "默认：交办丢弃或压提交后也能看到当时的代码" },
  { value: "git" as const, label: "记 Git 引用", title: "只记提交，在仓库里留引用防回收" },
];
function saveNoteReview(patch: Record<string, unknown>) {
  void saveConfig({ notes: { ...config.value.notes, review: { ...config.value.notes.review, ...patch } } }, "已保存标注复核设置");
}
const compareDraft = ref({ profile: "", model: "", effort: "" });
function addCompare() {
  if (!compareDraft.value.profile) return;
  const c = { profile: compareDraft.value.profile, ...(compareDraft.value.model.trim() ? { model: compareDraft.value.model.trim() } : {}), ...(compareDraft.value.effort.trim() ? { effort: compareDraft.value.effort.trim() } : {}) };
  void saveConfig({ memory: { ...config.value.memory, compare: [...config.value.memory.compare, c] } }, "已添加对比模型");
  compareDraft.value = { profile: "", model: "", effort: "" };
}
function removeCompare(i: number) {
  void saveConfig({ memory: { ...config.value.memory, compare: config.value.memory.compare.filter((_: unknown, j: number) => j !== i) } }, "已移除对比模型");
}
</script>

<template>
  <Skeleton v-if="!config" :rows="6" />
  <div v-else class="stack">
    <HelpText lead>全文检索始终可用（中文按双字切分，代码按标识符切分）。向量和重排可以用本机模型、云端接口或插件。</HelpText>

    <EmbeddingSettings v-if="config.embeddings" :source-line="sourceLine" />
    <RerankSettings v-if="config.rerank" :source-line="sourceLine" />

    <SetCard v-if="hostOwner()" id="set-search-plan" title="检索方式">
      <template #help>每类内容算几份、最多出几条、只看最近多久，搜索时照这里的来。空间还能在它的设置里单独改。也可以直接跟助理说，比如“查数先看口径，聊天只看最近一个月”，它会先拿最近真实的问题试给你看。</template>
      <div class="set-pad"><SearchPlanEntry /></div>
    </SetCard>

    <SetGate :keys="['search']" owner><SearchProviders /></SetGate>

    <SetCard v-if="featureOn('memory') && config.memory?.passive" id="set-passive-memory" title="对话前带上相关记忆" :keys="['memory']">
      <template #help>你发消息时，先按这条消息和它的前文（回复的那条、上一轮问答、所在的事项、群里刚说的）找相似的记忆，相似度过了门槛的最多 {{ config.memory.passive.limit }} 条附在消息后面，助理不用先想起来去查。新记下的、同一个空间里的占一点先：旧的、别处的要更像一些才带。没过门槛就什么都不加。需要开启向量检索。</template>
      <SetRow label="开启" hint="需要开启向量检索">
        <UiCheckbox :model-value="config.memory.passive.enabled" switch aria-label="对话前带上相关记忆" @change="(v) => savePassive({ enabled: v })" />
      </SetRow>
      <SetRow label="相似度门槛" :hint="config.rerank?.enabled && config.memory.passive.rerank ? '0.4–0.9；让重排再筛一遍时，只在它没来得及打分的时候用，而且至少按 0.7' : '0.4–0.9；越高带得越少、越准'" :off="!config.memory.passive.enabled">
        <input class="input set-num" type="number" inputmode="decimal" min="0.4" max="0.9" step="0.025" aria-label="相似度门槛" :value="config.memory.passive.threshold" @change="savePassive({ threshold: Math.max(0.4, Math.min(0.9, Number(($event.target as HTMLInputElement).value) || 0.6)) })" />
      </SetRow>
      <SetRow v-if="config.rerank?.enabled" label="让重排再筛一遍" hint="要多等一会儿，带得少。在真实对话上比过：条数差不多时，关着能带到的有用记忆是开着的两倍左右" :off="!config.memory.passive.enabled">
        <UiCheckbox :model-value="!!config.memory.passive.rerank" switch aria-label="让重排再筛一遍" @change="(v) => savePassive({ rerank: v })" />
      </SetRow>
      <template v-if="config.rerank?.enabled && config.memory.passive.rerank">
        <SetRow v-if="config.rerank.provider === 'local'" label="重排门槛" :hint="`先按相似度 0.4 以上取候选，从最像的开始打分，只带过了这个门槛的；3 秒里没排到的不带${rerankMissed}`" :off="!config.memory.passive.enabled">
          <input class="input set-num" type="number" inputmode="decimal" min="0.05" max="0.95" step="0.05" aria-label="重排门槛" :value="config.rerank.passiveThreshold" @change="saveRerank({ passiveThreshold: Math.max(0.05, Math.min(0.95, Number(($event.target as HTMLInputElement).value) || 0.5)) })" />
        </SetRow>
        <SetRow v-else label="重排门槛" :off="!config.memory.passive.enabled">
          <template #hint>云端接口和插件的分数不是本机模型的尺度，要按它们的分数另定；空着就只按上面的相似度门槛</template>
          <input class="input set-num" type="number" inputmode="decimal" step="any" aria-label="重排门槛" placeholder="不用" :value="config.rerank.pluginPassiveThreshold ?? ''" @change="setOtherThreshold" />
        </SetRow>
      </template>
    </SetCard>

    <SetCard v-if="config.search?.opening" id="set-opening-leads" title="对话前列出可能用得上的材料" :keys="['search']">
      <template #help>你发消息或把任务交给助理时，先按消息和前文（任务按内容）找意思最接近的材料和 Wiki 页面，一条一行（标题、日期、一句话）附在后面；助理对得上的直接打开，不用搜几遍才知道有它。只给线索，不替它读。你看不到的材料不会出现。需要开启向量检索。</template>
      <SetRow label="开启" hint="需要开启向量检索">
        <UiCheckbox :model-value="config.search.opening.enabled" switch aria-label="对话前列出可能用得上的材料" @change="(v) => saveOpening({ enabled: v })" />
      </SetRow>
      <SetRow label="开头最多几条" hint="0–20；新会话的第一条消息和每个任务带的" :off="!config.search.opening.enabled">
        <input class="input set-num" type="number" min="0" max="20" aria-label="开头最多几条" :value="config.search.opening.first" @change="(e) => saveOpening({ first: intIn(e, 0, 20, 8) })" />
      </SetRow>
      <SetRow label="之后每条消息最多几条" hint="0–20；只列没列过的，0 是只在开头列" :off="!config.search.opening.enabled">
        <input class="input set-num" type="number" min="0" max="20" aria-label="之后每条消息最多几条" :value="config.search.opening.later" @change="(e) => saveOpening({ later: intIn(e, 0, 20, 3) })" />
      </SetRow>
    </SetCard>

    <SetCard v-if="config.search && 'uses' in config.search" id="set-search-uses" title="检索时参考以往用上的材料" :keys="['search']">
      <template #help>每轮回答结束时记下搜过的话，和回答引用、途中打开的材料。以后有人问得相近，这些材料排得靠前，用得越多越好找。不分是谁问的，但看不到的材料照样不给，结果里也不说以前是谁问的。记录留三个月，访客问的不记。需要开启向量检索。</template>
      <SetRow label="开启" hint="关了只是不参与排序，记录照常留">
        <UiCheckbox :model-value="config.search.uses" switch aria-label="检索时参考以往用上的材料" @change="(v) => saveSearch({ uses: v })" />
      </SetRow>
    </SetCard>

    <SetCard v-if="config.agents?.promptLog || (featureOn('memory') && config.memory) || (featureOn('skills') && config.agents?.skillSuggest)" id="set-run-context" title="每次运行带上的经验和技能" :keys="['memory', 'agents']">
      <template #help>每次运行开始时，和它相近的偏好、经验和技能说明会放进给 Agent 的说明里，这里定多相近才带。实际带了什么，在运行页“上下文 → 看提示词”里看。需要开启向量检索：没有向量时，经验取最新的几条，技能给整份目录。</template>
      <SetRow v-if="featureOn('memory') && config.memory" label="经验的相似度门槛" hint="0–0.9；后台任务和交办只带相似度过了它的偏好与经验（最多 8 条），越高带得越少，0 是不筛。对话照旧带全部偏好">
        <input class="input set-num" type="number" inputmode="decimal" min="0" max="0.9" step="0.025" aria-label="经验的相似度门槛" :value="config.memory.lessonFloor" @change="saveLessonFloor" />
      </SetRow>
      <template v-if="featureOn('skills') && config.agents?.skillSuggest">
        <SetRow label="技能说明按相近程度带" hint="打开后说明里只列技能名字，和这条消息或任务相近的才附上说明；关掉就每次给整份目录">
          <UiCheckbox :model-value="config.agents.skillSuggest.enabled" switch aria-label="技能说明按相近程度带" @change="(v) => saveSkillSuggest({ enabled: v })" />
        </SetRow>
        <SetRow label="技能的相似度门槛" hint="0.3–0.9；越高带得越少。名字看着对得上的技能，Agent 仍可以自己去读" :off="!config.agents.skillSuggest.enabled">
          <input class="input set-num" type="number" inputmode="decimal" min="0.3" max="0.9" step="0.025" aria-label="技能的相似度门槛" :value="config.agents.skillSuggest.threshold" @change="(e) => saveSkillSuggest({ threshold: num(e, 0.3, 0.9, 0.55) })" />
        </SetRow>
        <SetRow label="要比别的技能明显更近" hint="0–8；技能有 30 个以上时，分数还要比全部技能的平均分高出这么多个标准差，越高带得越少，0 是只看门槛" :off="!config.agents.skillSuggest.enabled">
          <input class="input set-num" type="number" inputmode="decimal" min="0" max="8" step="0.25" aria-label="要比别的技能明显更近" :value="config.agents.skillSuggest.standout" @change="(e) => saveSkillSuggest({ standout: num(e, 0, 8, 3.5) })" />
        </SetRow>
        <SetRow label="每次最多带几个技能" hint="1–10" :off="!config.agents.skillSuggest.enabled">
          <input class="input set-num" type="number" min="1" max="10" aria-label="每次最多带几个技能" :value="config.agents.skillSuggest.limit" @change="(e) => saveSkillSuggest({ limit: intIn(e, 1, 10, 4) })" />
        </SetRow>
        <template v-if="config.agents.skillPromote">
          <SetRow label="提示该提给团队的个人技能" hint="每晚看一次：某人自己的技能用得多，问他要不要提给团队；几个人写了相近的，提醒你合成一份">
            <UiCheckbox :model-value="config.agents.skillPromote.enabled" switch aria-label="提示该提给团队的个人技能" @change="(v) => saveSkillPromote({ enabled: v })" />
          </SetRow>
          <SetRow label="用了几次算多" hint="1–100；一个个人技能在这么多次运行里被读过，就问它的主人" :off="!config.agents.skillPromote.enabled">
            <input class="input set-num" type="number" min="1" max="100" aria-label="用了几次算多" :value="config.agents.skillPromote.usedRuns" @change="(e) => saveSkillPromote({ usedRuns: intIn(e, 1, 100, 5) })" />
          </SetRow>
          <SetRow label="看最近几天" hint="1–60；只数这些天里的运行" :off="!config.agents.skillPromote.enabled">
            <input class="input set-num" type="number" min="1" max="60" aria-label="看最近几天" :value="config.agents.skillPromote.usedDays" @change="(e) => saveSkillPromote({ usedDays: intIn(e, 1, 60, 14) })" />
          </SetRow>
          <SetRow label="个人技能的相似度门槛" hint="0.5–0.99；两个技能说明的相似度过了它，算写的是同一件事，越高提示得越少" :off="!config.agents.skillPromote.enabled">
            <input class="input set-num" type="number" inputmode="decimal" min="0.5" max="0.99" step="0.01" aria-label="个人技能的相似度门槛" :value="config.agents.skillPromote.alike" @change="(e) => saveSkillPromote({ alike: num(e, 0.5, 0.99, 0.86) })" />
          </SetRow>
        </template>
      </template>
      <SetRow v-if="config.agents?.promptLog" label="保留提示词原文" hint="运行页“看提示词”要用；只存在这台机器上，同一份说明只存一次">
        <UiCheckbox :model-value="config.agents.promptLog.enabled" switch aria-label="保留提示词原文" @change="(v) => savePromptLog({ enabled: v })" />
      </SetRow>
      <SetRow v-if="config.agents?.promptLog" label="原文保留天数" hint="1–365；这么多天没再用到的清掉" :off="!config.agents.promptLog.enabled">
        <input class="input set-num" type="number" min="1" max="365" aria-label="原文保留天数" :value="config.agents.promptLog.days" @change="(e) => savePromptLog({ days: intIn(e, 1, 365, 90) })" />
      </SetRow>
    </SetCard>

    <SetGate v-if="featureOn('memory')" :keys="['memory']" owner>
      <ScheduleExtras task="asks-backfill"><AsksBackfillSettings /></ScheduleExtras>
    </SetGate>

    <DistillLimitsSettings v-if="featureOn('wiki', 'pages')" />

    <SetCard v-if="featureOn('memory') && config.memory" id="set-memory-quality" title="记忆质量" :keys="['memory', 'notes']">
      <template #help>新记忆写入前会先过一遍规则检查（免责式、超长（400 字以上）、转述材料、事件复述、无来源、重复），不合格的退回给模型并说明原因。之后由复核模型逐条保留、改写或撤回（每小时看一次，一个空间攒够一批或等满一段时间才复核，在“定时任务 → 复核新记忆”里改）；复核模型最好和写入的不是同一个，避免一个模型的习惯由它自己评判。结果在“记忆 → 质量”里按模型统计。</template>
      <SetRow label="复核新记忆" hint="只有复核保留或本人写的经验、偏好才会放进每次运行的提示里">
        <UiCheckbox :model-value="config.memory.review.enabled" switch aria-label="复核新记忆" @change="(v) => saveReview({ enabled: v })" />
      </SetRow>
      <SetRow label="复核用" block :off="!config.memory.review.enabled">
        <div class="pick3">
          <UiSelect :model-value="config.memory.review.profile ?? ''" size="sm" width="200px" aria-label="复核后端" :options="[{ value: '', label: '按角色“复核记忆”的设置' }, ...profileOptions]" @change="(v) => saveReview({ profile: v || undefined })" />
          <UiSelect :model-value="config.memory.review.model ?? ''" size="sm" width="180px" aria-label="复核模型" :options="modelOptionsFor(config.memory.review.profile, 'model', config.memory.review.model)" @change="(v) => saveReview({ model: v || undefined })" />
          <UiSelect :model-value="config.memory.review.effort ?? ''" size="sm" width="120px" aria-label="复核强度" :options="modelOptionsFor(config.memory.review.profile, 'effort', config.memory.review.effort, config.memory.review.model)" @change="(v) => saveReview({ effort: v || undefined })" />
        </div>
      </SetRow>
      <SetRow label="引用变了的记忆每天复核" :off="!config.memory.review.enabled">
        <template #hint><HelpText>复核过的记忆引用的代码或文档，被引的那段后来改了或删了，就再交给复核模型看一次：对照引用时的内容和现在的内容，保留、改写或撤回。最近 24 小时最多复核这么多条（0 是不复核），跟新记忆一起排。</HelpText></template>
        <input class="input set-num" type="number" min="0" max="200" aria-label="引用变了的记忆每天复核" :value="config.memory.review.citedPerDay ?? 20" @change="(e) => saveReview({ citedPerDay: intIn(e, 0, 200, 20) })" />
      </SetRow>
      <SetRow label="复核材料标注">
        <template #hint><HelpText>Agent 给材料加的标注先按一半的分量起作用；攒够一批（或等满一段时间，在“定时任务 → 复核材料标注”里改）由另一个模型对照原文和依据复核，保留的按八成分量起作用，撤回的不再起作用，拿不准的留给你；只有你自己确认的“有误”“不检索”才会把段落从检索结果里拿掉。复核用的模型在 Agent 页给 note-reviewer 选，最好和写标注的不是同一个。</HelpText></template>
        <UiCheckbox :model-value="config.notes.review.enabled" switch aria-label="复核材料标注" @change="(v) => saveNoteReview({ enabled: v })" />
      </SetRow>
      <SetRow label="每批标注数" hint="1–100" :off="!config.notes.review.enabled">
        <input class="input set-num" type="number" min="1" max="100" aria-label="每批标注数" :value="config.notes.review.batch" @change="(e) => saveNoteReview({ batch: intIn(e, 1, 100, 20) })" />
      </SetRow>
      <SetRow label="对比运行" block>
        <template #hint><HelpText>每次整理新材料时，再用下面的模型各跑一遍：它们的写入只记录不生效，经过同样的检查和复核，用来横向比较哪个模型记得更好。每多一个模型，整理的花费多一份。</HelpText></template>
        <div v-for="(c, i) in config.memory.compare" :key="i" class="cmp-row">
          <code class="small">{{ aiLine(c) }}</code>
          <button class="btn ghost sm icon" aria-label="移除" @click="removeCompare(i)"><Icon name="x" :size="14" /></button>
        </div>
        <div class="pick3">
          <UiSelect v-model="compareDraft.profile" size="sm" width="200px" aria-label="对比后端" placeholder="选择后端" :options="profileOptions" />
          <UiSelect v-if="scoped(compareDraft.profile) || (probes[compareDraft.profile]?.data?.models.length ?? 0) > 0" v-model="compareDraft.model" size="sm" width="180px" aria-label="对比模型" :options="modelOptionsFor(compareDraft.profile, 'model')" />
          <input v-else v-model="compareDraft.model" class="input sm" style="width: 160px" placeholder="模型（可选）" aria-label="对比模型" />
          <UiSelect v-if="effortsOf(compareDraft.profile, compareDraft.model || undefined).length" v-model="compareDraft.effort" size="sm" width="120px" aria-label="对比强度" :options="modelOptionsFor(compareDraft.profile, 'effort', undefined, compareDraft.model || undefined)" />
          <input v-else v-model="compareDraft.effort" class="input sm" style="width: 110px" placeholder="强度（可选）" aria-label="对比强度" />
          <button class="btn sm" :disabled="!compareDraft.profile" @click="addCompare">添加</button>
        </div>
      </SetRow>
    </SetCard>

    <SetCard v-if="config.citations" id="set-citations" title="引用" :keys="['citations']">
      <template #help>方案、评审意见和聊天整理结果里的引用，会记下被引的那一段；材料后来改了或删了，打开引用时仍能看到当时写的是什么。Wiki 页面和记忆只记段落的指纹，材料改了就排进复查。</template>
      <SetRow label="代码引用怎么留" block>
        <template #hint><HelpText>存原文：每处引用存下被引的那段代码（最多 8 KB），交办丢弃或工作分支压成一个提交后也能看到当时的代码。记 Git 引用：只记提交和路径，并在仓库里留一个引用防止那次提交被回收；对不上提交的（交办工作区里没提交的改动、换行不同）仍存原文。文档、网页等其他材料总是存原文。</HelpText></template>
        <UiSegmented :model-value="config.citations.codeSnapshot ?? 'text'" size="sm" aria-label="代码引用怎么留" :options="CODE_SNAPSHOT_OPTIONS" @change="saveCodeSnapshot" />
      </SetRow>
    </SetCard>
  </div>
</template>

<style scoped>
.pick3 {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.cmp-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 4px 2px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}
.warn-text {
  color: var(--warn);
}
</style>
