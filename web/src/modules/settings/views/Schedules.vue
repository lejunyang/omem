<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { get, post, put } from "../../../api";
import { state, fmtTime, relTime, toast } from "../../../store";
import { setTimeZone } from "../../../lib/time";
import { scheduleNames } from "../lib/schedule-names";
import { cronText } from "../../runs/lib/cron-text";
import { useSettings } from "../lib/ctx";
import { moduleOn, kindOn, hasCap, settingsKey } from "../../../lib/caps";
import { allows, useSchedules, type Schedule } from "../lib/schedule-access";
import CronEditor from "../../runs/components/CronEditor.vue";
import Icon from "../../../ui/Icon.vue";
import SetCard from "../components/SetCard.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import SetRow from "../components/SetRow.vue";
import ReadingTiers from "../components/ReadingTiers.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * 设置 → 助手 → 定时任务: the time zone, then every background task as one row (on/off, a short name,
 * when it runs, the last run), grouped by what it does. A row opens to the full description, the
 * schedule editor and the task's own settings.
 */
const { config, load, saveConfig } = useSettings();
const { jobs, data, error, loadSchedules } = useSchedules();
const schedules = computed(() => data.value?.schedules);
const next = computed(() => data.value?.next ?? {});
const labels = computed(() => data.value?.labels ?? {});
const rules = ref<Record<string, string>>({});
const open = ref<string | null>(null);
const showRules = computed(() => jobs.value && moduleOn("rules") && hasCap("rules.view"));
watch([showRules, () => state.me?.id, () => state.space], async ([show], _, cleanup) => {
  open.value = null;
  rules.value = {};
  if (!show) return;
  let current = true;
  cleanup(() => { current = false; });
  const list = await get<{ id: string; name: string }[]>("/api/rules").catch(() => []);
  if (current) rules.value = Object.fromEntries(list.map(r => [r.id, r.name]));
}, { immediate: true });

const GROUPS: { id: string; label: string; kinds: string[] }[] = [
  { id: "capture", label: "采集", kinds: ["lark-poll", "lark-docs-watch", "lark-kb-discover", "lark-kb-read", "lark-curate", "platform-sync", "material-checks", "repo-sync", "activity"] },
  { id: "organize", label: "整理", kinds: ["digest", "dream", "memory-organize", "topic-checks", "work-state", "wiki-coverage", "wiki-resolve", "asks-backfill", "archive-sweep", "homing-digest"] },
  { id: "items", label: "事项与流程", kinds: ["heartbeat", "item-sweep", "item-digest", "brief", "weekly-report", "rule"] },
  { id: "review", label: "复盘与质量", kinds: ["memory-review", "note-review", "quality-audit", "outcome-review", "replay", "eval-collect", "profile-review"] },
];
const grouped = computed(() => {
  const list = schedules.value ?? [];
  const known = new Set(GROUPS.flatMap((g) => g.kinds));
  const out = GROUPS.map((g) => ({ ...g, rows: g.kinds.flatMap((k) => list.filter((s) => s.kind === k)) }));
  out.push({ id: "other", label: "其他", kinds: [], rows: list.filter((s) => !known.has(s.kind)) });
  return out.filter((g) => g.rows.length);
});
const ruleId = (s: Schedule) => (s.kind === "rule" ? String(s.config?.ruleId ?? "") : "");
function nameOf(s: Schedule) {
  if (s.kind === "rule") return rules.value[ruleId(s)] ?? "规则";
  const full = labels.value[s.kind] ?? s.kind;
  return scheduleNames[s.kind] ?? (full.split("：")[0].length <= 16 ? full.split("：")[0] : `${full.slice(0, 16)}…`);
}
const fullOf = (s: Schedule) => (s.kind === "rule" ? `按规则「${nameOf(s)}」定时运行` : labels.value[s.kind] ?? s.kind);

const pending = ref(new Set<string>());
async function act(s: Schedule, flag: "canEdit" | "canRun" | "canConfigure", body?: Record<string, unknown>) {
  if (!schedules.value?.includes(s) || !allows(s, flag) || pending.value.has(s.id)) return;
  pending.value.add(s.id);
  const url = `/api/schedules/${encodeURIComponent(s.id)}`;
  const user = state.me?.id;
  try {
    if (flag === "canRun") {
      const result = body?.mine && s.personal
        ? await post<{ ok: boolean; runId: string }>(url + "/run", { mine: true })
        : await post<{ ok?: boolean; runId?: string }>(url + "/run");
      if (user !== state.me?.id) return;
      if (result?.ok === false) toast("未能触发这项任务", "error");
      else if (result?.runId) toast("已安排这次个人任务", "ok", `#/runs/${result.runId}`);
      else toast("已触发", "ok", "#/runs");
    } else {
      await put(url, body);
      if (user !== state.me?.id) return;
      toast("已更新", "ok");
      await loadSchedules();
    }
  } catch (e) {
    if (user === state.me?.id) toast((e as Error).message, "error");
  } finally {
    pending.value.delete(s.id);
  }
}
function saveScheduleConfig(s: Schedule, cfg: Record<string, unknown>) {
  return act(s, "canConfigure", { config: { ...s.config, ...cfg } });
}
function saveBatches(s: Schedule, e: Event) {
  const n = numIn(e, 1, 50, Number(s.config?.batchesPerDay ?? 5));
  if (n !== null) void saveScheduleConfig(s, { batchesPerDay: n });
}

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
function zoneOffset(z: string) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: z, timeZoneName: "shortOffset" }).formatToParts(new Date()).find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}
const zoneOptions = computed(() => {
  const all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  const cur = config.value?.timezone as string | undefined;
  return [...new Set([...(cur ? [cur] : []), browserZone, "UTC", ...all])].map((z) => ({ value: z, label: z, hint: zoneOffset(z) }));
});
async function saveTimezone(z: string) {
  if (!settingsKey("timezone").edit || !z || z === config.value?.timezone) return;
  await saveConfig({ timezone: z }, `时区改为 ${z}`);
  setTimeZone(config.value?.timezone);
  void load();
  void loadSchedules();
}

// The settings of single tasks, shown in their opened row.
async function saveCoverage(key: "nightly" | "perSpace", event: Event) {
  const input = event.target as HTMLInputElement;
  const value = Number(input.value);
  if (!input.value.trim() || !Number.isSafeInteger(value) || value < 0) {
    input.value = String(config.value.wiki.coverage[key]);
    toast("请填写 0 或正整数", "error");
    return;
  }
  await saveConfig({ wiki: { ...config.value.wiki, coverage: { ...config.value.wiki.coverage, [key]: value } } });
}
async function saveHeartbeat(patch: { gate?: "off" | "decision"; sweepHours?: number }) {
  await saveConfig({ heartbeat: { ...config.value.heartbeat, ...patch } }, "已保存巡检设置");
}
/** Who looks at new material that bears on watched items (`supervise.heartbeat.material`): 精读 alongside its reading, or a patrol of its own. */
const MATERIAL = [
  { value: "ingest" as const, label: "精读时一起看", title: "精读已经带着这件事排队或读过时，由精读判断要不要提醒你" },
  { value: "agent" as const, label: "巡检另起一次", title: "巡检照旧单独看这批材料，再决定要不要提醒你" },
];
const materialHint = { ingest: "精读带着这件事排队或读过时由它判断要不要提醒，巡检不再另看一遍", agent: "巡检单独再看一遍这批材料，多花一次运行" } as const;
async function saveMaterial(material: "ingest" | "agent") {
  const supervise = config.value.supervise ?? {};
  await saveConfig({ supervise: { ...supervise, heartbeat: { ...supervise.heartbeat, material } } }, material === "ingest" ? "和在盯的事有关的新消息由精读一起看" : "和在盯的事有关的新消息由巡检另起一次看");
}
async function saveSweepHours(raw: string) {
  const n = Number(raw);
  if (!raw.trim() || !Number.isFinite(n) || n < 1 || n > 72) return toast("小时数要在 1 到 72 之间", "error");
  await saveHeartbeat({ sweepHours: n });
}
async function saveWorkState(key: "days" | "people", raw: string, min: number, max: number) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n < min || n > max) return toast(`要在 ${min} 到 ${max} 之间`, "error");
  await saveConfig({ workState: { ...config.value.workState, [key]: n } }, "已保存");
}
/** A whole number in [min, max] from an input, or a toast and the old value back. */
function numIn(e: Event, min: number, max: number, old: number) {
  const input = e.target as HTMLInputElement;
  const n = Math.round(Number(input.value));
  if (!input.value.trim() || !Number.isFinite(n) || n < min || n > max) {
    input.value = String(old);
    toast(`要在 ${min} 到 ${max} 之间`, "error");
    return null;
  }
  return n;
}
// When the hourly reviews and the nightly dream wait for more (agents/jobs.ts reviewDue, the dream's gate).
async function saveReviewWait(kind: "memory-review" | "note-review", key: "minBatch" | "maxWaitHours", e: Event) {
  const area = kind === "memory-review" ? config.value.memory : config.value.notes;
  const n = numIn(e, 1, key === "minBatch" ? 100 : 168, area.review[key]);
  if (n === null) return;
  const patch = { ...area, review: { ...area.review, [key]: n } };
  await saveConfig(kind === "memory-review" ? { memory: patch } : { notes: patch }, "已保存");
}
async function saveDreamGate(key: "minMemories" | "minSaid" | "maxWaitDays", e: Event) {
  const n = numIn(e, 1, key === "maxWaitDays" ? 30 : 200, config.value.dream.gate[key]);
  if (n === null) return;
  await saveConfig({ dream: { ...config.value.dream, gate: { ...config.value.dream.gate, [key]: n } } }, "已保存");
}
async function saveIngest(key: "chatLines" | "chatChars" | "chatWaitMinutes", e: Event, max: number) {
  const n = numIn(e, 1, max, config.value.ingest[key]);
  if (n === null) return;
  await saveConfig({ ingest: { ...config.value.ingest, [key]: n } }, "已保存");
}
</script>

<template>
  <div class="stack">
    <SetCard v-if="config && config.timezone" id="set-timezone" title="时区" :keys="['timezone']">
      <template #help>任务的时间、免打扰和稍后汇总的时刻、每天的计数和额度，以及网页、飞书消息、给助手的材料里的时间，都按这个时区算，不看服务器和浏览器所在的时区。服务和它启动的 Agent 也用这个时区。改了马上生效，定时任务按新时区重新排。</template>
      <SetRow label="时区" :hint="browserZone !== config.timezone ? `这个浏览器在 ${browserZone}` : '和这个浏览器一致'">
        <UiSelect :model-value="config.timezone" :options="zoneOptions" size="sm" width="240px" aria-label="时区" @change="(z) => saveTimezone(z as string)" />
      </SetRow>
    </SetCard>

    <template v-if="jobs"><p v-if="error" class="card set-link" role="alert"><span class="grow">读不到定时任务：{{ error }}</span><button class="btn sm" @click="loadSchedules">重试</button></p>
    <Skeleton v-else-if="!schedules" variant="list" :rows="6" />
    <p v-else-if="!schedules.length" class="card set-link"><span class="grow">还没有定时任务：服务启动时会建好内置的那些，规则里的定时会自己加进来。</span><button class="btn sm" @click="loadSchedules">刷新</button></p>
    <SetCard v-for="g in grouped" v-else :id="`set-sched-${g.id}`" :key="g.id" :title="g.label">
      <template #aside><span class="muted small">{{ g.rows.filter((s) => s.enabled).length }}/{{ g.rows.length }} 开着</span></template>
      <div v-for="s in g.rows" :key="s.id" class="job" :class="{ open: open === s.id, off: !s.enabled }">
        <div class="job-row">
          <UiCheckbox :model-value="s.enabled" switch size="sm" :aria-label="`${nameOf(s)}：${s.enabled ? '开着' : '关着'}`" :disabled="!allows(s, 'canEdit') || pending.has(s.id)" @change="act(s, 'canEdit', { enabled: !s.enabled })" />
          <button type="button" class="job-name" :title="fullOf(s)" :aria-expanded="open === s.id" @click="open = open === s.id ? null : s.id">
            <span class="ellipsis">{{ nameOf(s) }}</span>
          </button>
          <span class="job-when">{{ cronText(s.cron) }}</span>
          <span class="job-last" :title="s.lastRunAt ? fmtTime(s.lastRunAt) : ''">{{ s.lastRunAt ? relTime(s.lastRunAt) : "从未运行" }}</span>
          <button class="btn ghost sm icon" :aria-label="`立即运行 ${nameOf(s)}`" title="立即运行" :disabled="!allows(s, 'canRun') || pending.has(s.id)" @click="act(s, 'canRun')"><Icon name="play" :size="14" /></button>
          <button class="btn ghost sm icon chev" :aria-label="open === s.id ? '收起' : '展开'" :aria-expanded="open === s.id" @click="open = open === s.id ? null : s.id"><Icon name="down" :size="14" /></button>
        </div>
        <div v-if="open === s.id" class="job-body">
          <p class="small job-full">
            {{ fullOf(s) }}
            <RouterLink v-if="showRules && ruleId(s)" :to="{ path: '/rules', query: { id: ruleId(s) } }">打开这条规则</RouterLink>
          </p>
          <div v-if="s.personal && allows(s, 'canRun')" class="row wrap">
            <button type="button" class="btn sm" :aria-label="s.personal" :disabled="pending.has(s.id)" @click="act(s, 'canRun', { mine: true })">{{ s.personal }}</button>
            <span class="muted small">只处理你的个人空间，计入今天的例行推进额度。</span>
          </div>
          <CronEditor v-if="allows(s, 'canEdit')" :model-value="s.cron" :timezone="config?.timezone" @change="(cron) => act(s, 'canEdit', { cron })" />
          <p v-else class="muted small">定时表达式（只读） <code>{{ s.cron }}</code></p>
          <p v-if="next[s.id]" class="small muted">下一次：{{ fmtTime(next[s.id]!) }}</p>

          <template v-if="allows(s, 'canConfigure')">
            <div v-if="s.kind === 'heartbeat' && settingsKey('heartbeat').edit && config?.heartbeat" class="job-opts">
              <SetRow label="先判断要不要巡检">
                <template #hint><span>先让决策模型看新材料和关注、等待中的事项有没有关系，没关系就不启动助手；没配决策模型时不起作用（<RouterLink :to="{ path: '/settings', query: { tab: 'agents', section: 'decision' } }">AI → 决策</RouterLink>）</span></template>
                <UiCheckbox :model-value="config.heartbeat.gate === 'decision'" switch aria-label="先判断要不要巡检" @change="(v) => saveHeartbeat({ gate: v ? 'decision' : 'off' })" />
              </SetRow>
              <SetRow v-if="settingsKey('supervise').edit" label="新消息里和在盯的事有关的" :hint="materialHint[config.supervise?.heartbeat?.material === 'agent' ? 'agent' : 'ingest']">
                <UiSegmented :model-value="config.supervise?.heartbeat?.material ?? 'ingest'" size="sm" aria-label="新消息里和在盯的事有关的" :options="MATERIAL" @change="(v) => saveMaterial(v)" />
              </SetRow>
              <SetRow label="跳过的材料隔几小时完整补看" hint="1–72">
                <input class="input set-num" type="number" inputmode="decimal" min="1" max="72" step="any" aria-label="完整补看的间隔（小时）" :value="config.heartbeat.sweepHours" @change="saveSweepHours(($event.target as HTMLInputElement).value)" />
              </SetRow>
            </div>
            <div v-else-if="s.kind === 'wiki-coverage' && settingsKey('wiki').edit && config?.wiki?.coverage" class="job-opts">
              <SetRow label="每晚总额（份）" hint="0 停止自动补写">
                <input class="input set-num" type="number" min="0" step="1" inputmode="numeric" aria-label="每晚总额（份）" :value="config.wiki.coverage.nightly" @change="saveCoverage('nightly', $event)" />
              </SetRow>
              <SetRow label="每空间最多（份）" hint="0 时手动补写也暂停">
                <input class="input set-num" type="number" min="0" step="1" inputmode="numeric" aria-label="每空间最多（份）" :value="config.wiki.coverage.perSpace" @change="saveCoverage('perSpace', $event)" />
              </SetRow>
            </div>
            <div v-else-if="s.kind === 'work-state' && settingsKey('workState').edit && config?.workState" class="job-opts">
              <p class="small muted">结果在 Wiki 的个人空间：<a href="#/wiki/personal/state/work">工作近况</a>和 people/ 下的人物卡，可以直接改；页面里“本人补充”一节整理时原样保留。</p>
              <SetRow label="看最近几天" hint="3–60">
                <input class="input set-num" type="number" inputmode="numeric" min="3" max="60" aria-label="看最近几天" :value="config.workState.days" @change="saveWorkState('days', ($event.target as HTMLInputElement).value, 3, 60)" />
              </SetRow>
              <SetRow label="每晚最多更新几张人物卡" hint="0–50">
                <input class="input set-num" type="number" inputmode="numeric" min="0" max="50" aria-label="每晚最多更新几张人物卡" :value="config.workState.people" @change="saveWorkState('people', ($event.target as HTMLInputElement).value, 0, 50)" />
              </SetRow>
              <SetRow label="把近况摘要带进对话" hint="也带进巡检、有人找你的分诊和会后说明">
                <UiCheckbox :model-value="config.workState.inject" switch aria-label="把近况摘要带进对话" @change="(v) => saveConfig({ workState: { ...config.workState, inject: v } }, '已保存')" />
              </SetRow>
            </div>
            <div v-else-if="(s.kind === 'memory-review' && settingsKey('memory').edit && config?.memory?.review) || (s.kind === 'note-review' && settingsKey('notes').edit && config?.notes?.review)" class="job-opts">
              <p class="small muted">每到点看一次各空间，攒够一批才复核，免得为一两条也启动一次复核模型；零星几条最多等到下面的小时数。手动“立即运行”不等。</p>
              <SetRow label="攒够几条再复核" hint="1–100">
                <input class="input set-num" type="number" inputmode="numeric" min="1" max="100" aria-label="攒够几条再复核" :value="(s.kind === 'memory-review' ? config.memory : config.notes).review.minBatch" @change="saveReviewWait(s.kind as 'memory-review', 'minBatch', $event)" />
              </SetRow>
              <SetRow label="不够一批时最多等几小时" hint="1–168；从这个空间上次复核完算起">
                <input class="input set-num" type="number" inputmode="numeric" min="1" max="168" aria-label="不够一批时最多等几小时" :value="(s.kind === 'memory-review' ? config.memory : config.notes).review.maxWaitHours" @change="saveReviewWait(s.kind as 'memory-review', 'maxWaitHours', $event)" />
              </SetRow>
            </div>
            <div v-else-if="s.kind === 'dream' && settingsKey('dream').edit && config?.dream?.gate" class="job-opts">
              <p class="small muted">没有新的记忆、事项和你说的话时不整理，也不为存量记忆单独启动。变化不多时（下面两项都没到，也没有不足信号、要合并的经验和要提炼的目录）留到之后的晚上一起做，最多隔下面的天数。手动“立即运行”不等。</p>
              <SetRow label="攒够几条有变化的记忆" hint="1–200">
                <input class="input set-num" type="number" inputmode="numeric" min="1" max="200" aria-label="攒够几条有变化的记忆" :value="config.dream.gate.minMemories" @change="saveDreamGate('minMemories', $event)" />
              </SetRow>
              <SetRow label="或你说了几句话" hint="1–200">
                <input class="input set-num" type="number" inputmode="numeric" min="1" max="200" aria-label="或你说了几句话" :value="config.dream.gate.minSaid" @change="saveDreamGate('minSaid', $event)" />
              </SetRow>
              <SetRow label="最多隔几天整理一次" hint="1–30">
                <input class="input set-num" type="number" inputmode="numeric" min="1" max="30" aria-label="最多隔几天整理一次" :value="config.dream.gate.maxWaitDays" @change="saveDreamGate('maxWaitDays', $event)" />
              </SetRow>
            </div>
            <div v-else-if="s.kind === 'asks-backfill'" class="job-opts">
              <SetRow label="每天最多几批" hint="1–50，手动运行也计入">
                <input class="input set-num" type="number" min="1" max="50" aria-label="每天最多几批" :value="s.config?.batchesPerDay ?? 5" @change="saveBatches(s, $event)" />
              </SetRow>
            </div>
            <div v-else-if="s.kind === 'lark-curate'" class="job-opts">
              <SetRow label="筛选方向" block>
                <textarea class="textarea" rows="2" aria-label="筛选方向" :value="String(s.config?.direction ?? '')" placeholder="例如：和项目A、后端架构、我负责的模块相关的群；需要我回复或决定的讨论" @change="saveScheduleConfig(s, { direction: ($event.target as HTMLTextAreaElement).value })" />
              </SetRow>
            </div>
            <p v-else-if="s.kind === 'item-sweep'" class="small muted">多少天没进展算过期，在 <RouterLink :to="{ path: '/settings', query: { card: 'item-expiry' } }">推进工作 → 事项自动收尾</RouterLink> 里设。</p>
            <p v-else-if="s.kind === 'quality-audit' || s.kind === 'replay'" class="small muted">每晚抽几页、几题，在 <RouterLink :to="{ path: '/settings', query: { tab: 'review' } }">自检与复盘</RouterLink> 里设。</p>
            <p v-else-if="s.kind === 'outcome-review'" class="small muted">每晚复查几条，在 <RouterLink :to="{ path: '/settings', query: { card: 'reply-outcome' } }">代你回复 → 回复发出后看有没有用</RouterLink> 里设。</p>
          </template>
        </div>
      </div>
    </SetCard>
    <SetCard v-if="kindOn('chats') && config?.ingest" id="set-chat-ingest" title="聊天新消息攒一批再整理" :keys="['ingest']">
      <template #help>群聊和私聊里来了新消息，不是每来一两句就启动一次整理：零星几句短消息先等一会儿，和之后的消息一起读；没读的攒到下面的行数或字数，就在半分钟内整理。没攒够时等多久，按下面“聊天按档位读”里这个会话的档位。等的时候来了文档，或规则要求马上采集这个群，也不再等。</template>
      <SetRow label="攒够几行" hint="1–500">
        <input class="input set-num" type="number" inputmode="numeric" min="1" max="500" aria-label="攒够几行" :value="config.ingest.chatLines" @change="saveIngest('chatLines', $event, 500)" />
      </SetRow>
      <SetRow label="或攒够几个字" hint="1–200000">
        <input class="input set-num" type="number" inputmode="numeric" min="1" max="200000" aria-label="或攒够几个字" :value="config.ingest.chatChars" @change="saveIngest('chatChars', $event, 200000)" />
      </SetRow>
      <SetRow label="事项跟进等整理多久" hint="1–240 分钟，另加固定的 45 分钟；整理没读完的，到时间跟进自己读。“常规”档没单独设过安静时间时，也按这个数">
        <input class="input set-num" type="number" inputmode="numeric" min="1" max="240" aria-label="事项跟进等整理多久（分钟）" :value="config.ingest.chatWaitMinutes" @change="saveIngest('chatWaitMinutes', $event, 240)" />
      </SetRow>
    </SetCard>
    <ReadingTiers v-if="kindOn('chats') && config?.ingest?.tiers" /></template>
  </div>
</template>

<style scoped>
.grow {
  flex: 1;
  min-width: 0;
}
.job {
  border-top: 1px solid var(--line);
  min-width: 0;
}
.job-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) 128px 92px auto auto;
  align-items: center;
  gap: 12px;
  padding: 8px 12px 8px 18px;
  min-width: 0;
}
.job-name {
  display: flex;
  min-width: 0;
  border: 0;
  background: none;
  padding: 4px 0;
  font: inherit;
  font-size: 14px;
  color: var(--ink);
  text-align: left;
  cursor: pointer;
}
.job.off .job-name {
  color: var(--muted);
}
.job-when {
  font-size: 13px;
  color: var(--ink-2);
  white-space: nowrap;
}
.job-last {
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
  text-align: right;
}
.chev :deep(svg) {
  transition: transform 0.15s ease;
}
.job.open .chev :deep(svg) {
  transform: rotate(180deg);
}
.job-body {
  display: grid;
  gap: 12px;
  padding: 4px 18px 16px 62px;
  min-width: 0;
}
.job-full {
  margin: 0;
  color: var(--ink-2);
  line-height: 1.6;
}
.job-full a {
  margin-left: 4px;
}
/* The task's own settings: rows without the card's inset. */
.job-opts {
  display: grid;
  border-bottom: 1px solid var(--line);
}
.job-opts > :deep(.set-row) {
  padding-left: 0;
  padding-right: 0;
}
.job-opts > p {
  margin: 0 0 8px;
}
@media (max-width: 640px) {
  .job-row {
    grid-template-columns: auto minmax(0, 1fr) auto auto;
    grid-template-areas: "sw name run chev" ". when when when";
    gap: 2px 10px;
    padding: 8px 8px 8px 14px;
  }
  .job-row > :nth-child(1) {
    grid-area: sw;
  }
  .job-row > .job-name {
    grid-area: name;
  }
  .job-row > .job-when {
    grid-area: when;
    font-size: 12px;
    color: var(--muted);
  }
  .job-row > .job-last {
    display: none;
  }
  .job-row > :nth-child(5) {
    grid-area: run;
  }
  .job-row > .chev {
    grid-area: chev;
  }
  .job-body {
    padding: 4px 14px 16px;
  }
}
</style>
