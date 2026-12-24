<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { authUrl, get, onServerEvent, post, put } from "../../../api";
import { fmt } from "../../../lib/time";
import {
  baselineText, CHECK_KIND, checkTarget, exceptionable, FINDING_STATUS, filterFindings, findingPlace, fixDefault, fixState, groupCompare, groupFindings,
  LEVEL_LABEL, missingNode, OUTCOME, PAIR_HOW, pairsWith, pairsWithout, pairSure, ruleText, udPath,
  type CheckDetail, type CompareSection, type CompareView, type FindingFilter, type FindingGroup, type FixView, type NodePair, type StoredFinding, type UiCheck,
} from "../lib/uidesign";
import { state, toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import MonoLine from "../../../ui/MonoLine.vue";
import RichText from "../../../ui/RichText.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import VirtualList from "../../../ui/VirtualList.vue";

/**
 * One interface check (docs/v2/loops/ui-design.md §8.5): its findings grouped by rule, errors first, each with
 * where it is (`文件:行` to copy, or the element's selector), what was expected and found, the suggested
 * fix. Several can be picked and marked fixed, ignored (optionally written down as a spec exception,
 * which proposes one on the spec), opened again, or handed to a style-only delegation (交给修复,
 * `POST /api/uidesign/fix`); filters by status, level and rule.
 *
 * A comparison (§8.4) says what it was against, lists its findings by part (missing, extra, then the four
 * layers) and has a block of node pairs: the ones it uses (people's, matched by selector, matched by
 * score and how sure), people's to remove or add one to (`PUT /api/uidesign/pairs`), prefilled from a
 * “没找到” finding's “指给它”.
 */
const props = defineProps<{ id: string }>();
const check = ref<UiCheck | null>(null);
const findings = ref<StoredFinding[]>([]);
const fix = ref<FixView | null>(null);
const compare = ref<CompareView | null>(null);
const failed = ref("");
let seq = 0;
async function load() {
  const my = ++seq;
  try {
    const r = await get<CheckDetail>(`/api/uidesign/checks/${encodeURIComponent(props.id)}`);
    if (my !== seq) return;
    check.value = r.check;
    findings.value = r.findings;
    fix.value = r.fix ?? null;
    // The pairs block loads its own (heavier) detail; the rest of `compare` comes with every load.
    compare.value = r.compare ? { ...r.compare, ...(pairsData.value ? { kept: pairsData.value.kept, used: pairsData.value.used, missing: pairsData.value.missing } : {}) } : null;
    failed.value = "";
    const ids = new Set(r.findings.map((f) => f.id));
    picked.value = picked.value.filter((x) => ids.has(x));
    if (fixSpace.value === null) fixSpace.value = fixDefault(r.fix);
    if (!fixBranch.value && r.fix?.branch) fixBranch.value = r.fix.branch;
  } catch (e) {
    if (my === seq) failed.value = (e as Error).message;
  }
}
void load();
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  if (e.type === "changed" && e.entity.startsWith("uidesign")) {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 800);
  }
});
onBeforeUnmount(() => { ++seq; ++pairsSeq; off(); clearTimeout(timer); });

const filter = ref<FindingFilter>({ status: "open", level: "", rule: "" });
watch(() => props.id, () => { filter.value = { status: "open", level: "", rule: "" }; picked.value = []; });
const shown = computed(() => filterFindings(findings.value, filter.value));
const isCompare = computed(() => check.value?.kind === "compare");
const groups = computed(() => (isCompare.value ? [] : groupFindings(shown.value)));
const sections = computed<CompareSection[]>(() => (isCompare.value ? groupCompare(shown.value) : []));
type Row = { key: string; section?: CompareSection; group?: FindingGroup; f?: StoredFinding };
const rows = computed<Row[]>(() => {
  const ofGroup = (g: FindingGroup, part = ""): Row[] => [{ key: `g:${part}:${g.rule}`, group: g }, ...g.items.map((f) => ({ key: f.id, group: g, f }))];
  if (!isCompare.value) return groups.value.flatMap((g) => ofGroup(g));
  // “没找到” and “多出来的” are one rule each: the part's heading says it, no rule row under it.
  const bare = (s: CompareSection) => (s.part === "missing" || s.part === "extra") && s.groups.length === 1;
  return sections.value.flatMap((s) => [{ key: `s:${s.part}`, section: s }, ...s.groups.flatMap((g) => (bare(s) ? ofGroup(g, s.part).slice(1) : ofGroup(g, s.part)))]);
});
const count = (s: StoredFinding["status"]) => findings.value.filter((f) => f.status === s).length;
const statusOptions = computed(() => [
  { value: "open" as const, label: `开着 ${count("open")}` },
  { value: "fixed" as const, label: `已改 ${count("fixed")}` },
  { value: "ignored" as const, label: `已忽略 ${count("ignored")}` },
  { value: "" as const, label: `全部 ${findings.value.length}` },
]);
const levelOptions = [{ value: "" as const, label: "所有级别" }, { value: "error" as const, label: "错误" }, { value: "warn" as const, label: "提醒" }, { value: "design" as const, label: "规范要改" }];
const ruleOptions = computed(() => [{ value: "", label: "所有规则" }, ...[...new Set(findings.value.map((f) => f.rule))].map((r) => ({ value: r, label: ruleText(r), hint: r }))]);

const picked = ref<string[]>([]);
const pickedSet = computed(() => new Set(picked.value));
const groupAll = (items: StoredFinding[]) => items.length > 0 && items.every((f) => pickedSet.value.has(f.id));
function toggleMany(items: StoredFinding[], on: boolean) {
  const ids = items.map((f) => f.id);
  picked.value = on ? [...new Set([...picked.value, ...ids])] : picked.value.filter((x) => !ids.includes(x));
}
const sectionItems = (s: CompareSection) => s.groups.flatMap((g) => g.items);
const allShown = computed(() => shown.value.length > 0 && shown.value.every((f) => pickedSet.value.has(f.id)));
const toggleAll = (on: boolean) => (picked.value = on ? shown.value.map((f) => f.id) : []);
const pickedFindings = computed(() => findings.value.filter((f) => pickedSet.value.has(f.id)));

/** One of the panels under the batch bar: 忽略 or 交给修复. */
const panel = ref<"" | "ignore" | "fix">("");
const togglePanel = (p: "ignore" | "fix") => (panel.value = panel.value === p ? "" : p);
watch(() => picked.value.length, (n) => { if (!n) panel.value = ""; });

const asException = ref(false);
const reason = ref("");
const exceptionOk = computed(() => pickedFindings.value.every(exceptionable));
async function apply(status: StoredFinding["status"]) {
  const list = pickedFindings.value;
  if (!list.length) return;
  const exception = status === "ignored" && asException.value && exceptionOk.value;
  if (exception && !reason.value.trim()) return toast("记成例外要写理由", "error");
  try {
    const r = await post<{ results: { id: string; status: string; proposal?: string; error?: string }[] }>("/api/uidesign/findings/status", {
      updates: list.map((f) => ({ id: f.id, status, ...(reason.value.trim() && status === "ignored" ? { note: reason.value.trim() } : {}), ...(exception ? { exception: true } : {}) })),
    });
    const bad = r.results.filter((x) => x.error);
    const proposals = r.results.filter((x) => x.proposal).length;
    const done = r.results.length - bad.length;
    toast(`${done} 条${status === "fixed" ? "标成已改" : status === "ignored" ? "已忽略" : "重新打开"}${proposals ? `，提了 ${proposals} 条例外提议，等改规范的人接受` : ""}${bad.length ? `；${bad.length} 条没改：${bad[0].error}` : ""}`, bad.length ? "error" : "ok", proposals && check.value?.spec ? `#${udPath("specs", check.value.spec)}?part=proposals` : undefined);
    picked.value = [];
    panel.value = "";
    asException.value = false;
    reason.value = "";
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

// ---- 交给修复 ----
const fixSpace = ref<string | null>(null);
const fixBranch = ref("");
const fixNote = ref("");
const fixing = ref(false);
const started = ref<{ runId: string; branch: string; count: number } | null>(null);
const fixNow = computed(() => fixState(pickedFindings.value, fix.value, fixSpace.value));
/** The button in the bar: any repository could take it (the panel says which and why not). */
const fixAny = computed(() => fixState(pickedFindings.value, fix.value, fix.value?.spaces.find((s) => s.ok)?.id ?? fixSpace.value));
const spaceOptions = computed(() => (fix.value?.spaces ?? []).map((s) => ({ value: s.id, label: s.name, hint: s.ok ? s.id : "不能交" })));
async function startFix() {
  const st = fixNow.value;
  if (!st.ok || !fixSpace.value) return;
  if (!fixBranch.value.trim()) return toast("写要修的分支", "error");
  fixing.value = true;
  try {
    const ids = pickedFindings.value.filter((f) => !!f.file).map((f) => f.id);
    const r = await post<{ runId: string; branch: string }>("/api/uidesign/fix", {
      repo_space: fixSpace.value, branch: fixBranch.value.trim(), findings: ids, ...(fixNote.value.trim() ? { request: fixNote.value.trim() } : {}),
    });
    started.value = { runId: r.runId, branch: r.branch, count: ids.length };
    toast(`已交给修复：${ids.length} 条问题，改在新分支 ${r.branch}`, "ok", `#/code/${r.runId}`);
    picked.value = [];
    panel.value = "";
    fixNote.value = "";
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    fixing.value = false;
  }
}

// ---- 对应关系 (comparisons) ----
const pairsOpen = ref(false);
const pairsData = ref<Pick<CompareView, "kept" | "used" | "missing" | "note"> | null>(null);
const pairsLoading = ref(false);
let pairsSeq = 0;
async function loadPairs() {
  const my = ++pairsSeq;
  pairsLoading.value = true;
  try {
    const r = await get<CheckDetail>(`/api/uidesign/checks/${encodeURIComponent(props.id)}?pairs=1`);
    if (my !== pairsSeq || !r.compare) return;
    pairsData.value = { kept: r.compare.kept, used: r.compare.used, missing: r.compare.missing, note: r.compare.note };
    compare.value = r.compare;
  } catch (e) {
    if (my === pairsSeq) toast((e as Error).message, "error");
  } finally {
    if (my === pairsSeq) pairsLoading.value = false;
  }
}
watch(pairsOpen, (on) => { if (on && !pairsData.value) void loadPairs(); });
const kept = computed<NodePair[]>(() => (pairsData.value?.kept?.pairs ?? []).map((p) => ({ expected: p.expected.value, actual: p.actual.value })));
const addExpected = ref("");
const addActual = ref("");
const addError = ref("");
const saving = ref(false);
const saved = ref(false);
const pairsBox = ref<HTMLElement | null>(null);
const actualInput = ref<HTMLInputElement | null>(null);
async function savePairs(next: NodePair[]) {
  const key = compare.value?.key;
  if (!key) return false;
  saving.value = true;
  try {
    await put("/api/uidesign/pairs", { space: key.space, baseline: key.baseline, page: key.page, root: key.root, pairs: next });
    saved.value = true;
    await loadPairs();
    return true;
  } catch (e) {
    toast((e as Error).message, "error");
    return false;
  } finally {
    saving.value = false;
  }
}
async function addPair() {
  const r = pairsWith(kept.value, { expected: addExpected.value, actual: addActual.value });
  if ("error" in r) return void (addError.value = r.error);
  addError.value = "";
  if (await savePairs(r.pairs)) addExpected.value = addActual.value = "";
}
const removePair = (i: number) => void savePairs(pairsWithout(kept.value, i));
/** “指给它”: open the pairs block with this baseline node on the left, the page side to fill. */
async function pointAt(f: StoredFinding) {
  pairsOpen.value = true;
  if (!pairsData.value) await loadPairs();
  addExpected.value = missingNode(f, pairsData.value?.missing) ?? "";
  addError.value = "";
  await nextTick();
  pairsBox.value?.scrollIntoView({ block: "start", behavior: "smooth" });
  actualInput.value?.focus({ preventScroll: true });
}
const showUsed = ref(false);
const usedLine = computed(() => {
  const u = pairsData.value?.used;
  if (!u) return "";
  return [u.person ? `人给的 ${u.person}` : "", u.selector ? `按相同选择器 ${u.selector}` : "", u.auto ? `按组件、文字和位置 ${u.auto}` : ""].filter(Boolean).join(" · ") || "没有配上的节点";
});

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`已复制 ${text}`, "ok");
  } catch {
    toast("复制失败，请手动选中复制", "error");
  }
}
const target = computed(() => (check.value ? checkTarget(check.value) : null));
const baseline = computed(() => baselineText(compare.value?.baseline));
const shotSrc = (s: string) => (s.startsWith("/api/") ? authUrl(s) : s);
const levelTone = (l: string) => (l === "error" ? "danger" : l === "warn" ? "warn" : "accent");
const targetLinkText = (link: string) => (link.startsWith("#/code") ? "看交办" : link.startsWith("#/uidesign/protos") ? "看原型" : "看运行");
const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;
</script>

<template>
  <Skeleton v-if="!check && !failed" variant="text" :rows="8" />
  <div v-else-if="failed" class="card pad err" role="alert">{{ failed }}</div>
  <article v-else-if="check && target" class="ud-check">
    <header class="ud-c-head">
      <h2>{{ CHECK_KIND[check.kind] }}检查 · <span :title="target.title">{{ target.text }}</span></h2>
      <p v-if="baseline" class="ud-base small">
        <span class="muted">对照的基准</span>
        <span class="badge">{{ baseline.kind }}</span>
        <a v-if="baseline.link && baseline.external" :href="baseline.link" target="_blank" rel="noopener" class="ud-base-t">{{ baseline.text }}<Icon name="external" :size="12" /></a>
        <a v-else-if="baseline.link" :href="baseline.link" class="ud-base-t">{{ baseline.text }}</a>
        <span v-else class="ud-base-t">{{ baseline.text }}</span>
      </p>
      <p class="row wrap small">
        <span class="badge" :class="OUTCOME[check.outcome].tone">{{ OUTCOME[check.outcome].label }}</span>
        <span class="muted">{{ fmt(check.createdAt, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) }}</span>
        <span v-if="check.scene" class="muted">场景 {{ check.scene }}</span>
        <span v-if="check.spec" class="muted">规范 <router-link :to="udPath('specs', check.spec)">{{ check.spec }}</router-link></span>
        <span class="muted">错误 {{ check.summary.error }} · 提醒 {{ check.summary.warn }}{{ check.summary.design ? ` · 规范要改 ${check.summary.design}` : "" }}{{ check.summary.ignored ? ` · 忽略 ${check.summary.ignored}` : "" }}{{ check.summary.files !== undefined ? ` · ${check.summary.files} 个文件` : "" }}{{ check.summary.nodes !== undefined ? ` · ${check.summary.nodes} 个元素` : "" }}</span>
        <a v-if="target.link" :href="target.link">{{ targetLinkText(target.link) }}</a>
      </p>
      <p v-if="check.summary.note" class="small muted">{{ check.summary.note }}</p>
    </header>

    <!-- 对应关系: which baseline node is which page node. -->
    <section v-if="isCompare && compare" ref="pairsBox" class="ud-pairs" aria-labelledby="ud-pairs-h">
      <div class="row wrap ud-pairs-head">
        <h3 id="ud-pairs-h">对应关系</h3>
        <span v-if="pairsData?.used" class="small muted">{{ usedLine }}</span>
        <span class="spacer" />
        <button type="button" class="btn ghost sm" :aria-expanded="pairsOpen" @click="pairsOpen = !pairsOpen">{{ pairsOpen ? "收起" : "看和改" }}</button>
      </div>
      <p v-if="!pairsOpen" class="small muted">基准和页面的节点先配上才比得了。结构相同的两边按选择器自动配；配不上的，给区域的根配一对，下次同一个基准对这个页面自动用上。</p>
      <template v-else>
        <Skeleton v-if="pairsLoading && !pairsData" :rows="3" />
        <template v-else-if="pairsData">
          <p v-if="!compare.key" class="small muted">这次检查的页面快照不在了，存不了对应关系。</p>
          <template v-else>
            <div class="ud-kept">
              <p class="small ud-sub">人给的 <span class="muted">· {{ kept.length ? `${kept.length} 对，存在 ${spaceName(compare.key.space)}` : "还没有" }}</span></p>
              <ol v-if="pairsData.kept?.pairs.length" class="ud-kept-list">
                <li v-for="(p, i) in pairsData.kept.pairs" :key="`${p.expected.value}>${p.actual.value}`">
                  <span class="ud-side">
                    <span class="muted small">基准</span>
                    <span :class="{ gone: !p.expected.found }">{{ p.expected.label }}</span>
                    <MonoLine class="ud-node" :text="p.expected.value" />
                    <span v-if="!p.expected.found" class="small ud-warn">这次的基准里没找到</span>
                  </span>
                  <span class="ud-arrow" aria-hidden="true">↔</span>
                  <span class="ud-side">
                    <span class="muted small">页面</span>
                    <span :class="{ gone: !p.actual.found }">{{ p.actual.label }}</span>
                    <MonoLine class="ud-node" :text="p.actual.value" />
                    <span v-if="!p.actual.found" class="small ud-warn">这次的页面里没找到</span>
                  </span>
                  <button type="button" class="btn ghost sm" :disabled="saving" :aria-label="`删掉第 ${i + 1} 对`" @click="removePair(i)">删掉</button>
                </li>
              </ol>
              <form class="ud-add" @submit.prevent="addPair">
                <label class="field"><span>基准节点</span><input v-model="addExpected" class="input mono sm" placeholder="节点 id 或选择器" aria-label="基准节点的 id 或选择器" /></label>
                <span class="ud-arrow" aria-hidden="true">↔</span>
                <label class="field"><span>页面节点</span><input ref="actualInput" v-model="addActual" class="input mono sm" placeholder="节点 id 或选择器" aria-label="页面节点的 id 或选择器" /></label>
                <button class="btn sm" :disabled="saving || !addExpected.trim() || !addActual.trim()">加一对</button>
              </form>
              <p v-if="addError" class="small ud-err" role="alert">{{ addError }}</p>
              <p class="small muted">节点写 id 或选择器：基准一边用快照或 Figma 节点树里的，页面一边用页面快照里的（问题清单里的选择器可以直接复制）。在“没找到”的问题上点“指给它”会把基准一边填好。</p>
              <p v-if="saved" class="ud-saved small" role="status"><Icon name="check" :size="13" />已存下。要看配上之后的结果，在对话里让助手对这个页面再对照一次（同一个基准），存下的对应关系会自动用上。</p>
            </div>

            <div v-if="pairsData.used" class="ud-used">
              <button type="button" class="lnk small" :aria-expanded="showUsed" @click="showUsed = !showUsed">这次用上的 {{ pairsData.used.total }} 对{{ showUsed ? " · 收起" : " · 展开" }}</button>
              <template v-if="showUsed">
                <ol class="ud-used-list">
                  <li v-for="(u, i) in pairsData.used.list" :key="i">
                    <span class="ud-how" :class="u.how">{{ PAIR_HOW[u.how] }}<template v-if="u.how === 'auto'"> · {{ pairSure(u.score) }}（{{ u.score }}）</template></span>
                    <span class="ud-used-pair"><span :title="u.expected">{{ u.expectedLabel }}</span><span class="muted" aria-hidden="true"> ↔ </span><span :title="u.actual">{{ u.actualLabel }}</span></span>
                  </li>
                </ol>
                <p v-if="pairsData.used.total > pairsData.used.list.length" class="small muted">只列前 {{ pairsData.used.list.length }} 对：人给的、按选择器配的在前，按打分配的从把握小的排起。</p>
              </template>
            </div>
            <p v-if="pairsData.note" class="small muted">{{ pairsData.note }}</p>
          </template>
        </template>
      </template>
    </section>

    <p v-if="!findings.length" class="muted">{{ check.outcome === "unchecked" ? "这一次没查：规范读不了。修好规范后再查一次。" : "这次检查没有问题。" }}</p>
    <template v-else>
      <div class="row wrap ud-filters">
        <UiSelect v-model="filter.status" size="sm" width="130px" :options="statusOptions" aria-label="状态" />
        <UiSelect v-model="filter.level" size="sm" width="120px" :options="levelOptions" aria-label="级别" />
        <UiSelect v-model="filter.rule" size="sm" width="200px" :options="ruleOptions" aria-label="规则" />
        <span class="small muted">{{ shown.length }} 条</span>
      </div>

      <div class="ud-batch" :class="{ on: picked.length }">
        <UiCheckbox :model-value="allShown" size="sm" :disabled="!shown.length" aria-label="全选" @change="toggleAll" />
        <span class="small">{{ picked.length ? `选了 ${picked.length} 条` : "勾选后成批处理" }}</span>
        <span class="spacer" />
        <template v-if="picked.length">
          <button class="btn sm" @click="apply('fixed')">标成已改</button>
          <button class="btn sm" :class="{ on: panel === 'ignore' }" :aria-expanded="panel === 'ignore'" @click="togglePanel('ignore')">忽略…</button>
          <button class="btn ghost sm" @click="apply('open')">重新打开</button>
          <button class="btn sm" :class="{ on: panel === 'fix' }" :disabled="!fixAny.ok" :aria-expanded="panel === 'fix'" :title="fixAny.reason ?? ''" @click="togglePanel('fix')"><Icon name="code" :size="13" />交给修复…</button>
        </template>
      </div>
      <p v-if="picked.length && !fixAny.ok && fixAny.reason" class="small muted ud-why">交给修复用不了：{{ fixAny.reason }}</p>

      <div v-if="panel === 'ignore' && picked.length" class="ud-panel">
        <UiCheckbox v-model="asException" size="sm" :disabled="!exceptionOk">记成例外（给规范提一条例外，等改规范的人接受）</UiCheckbox>
        <p v-if="!exceptionOk" class="small muted">选中的有对照检查的问题，对照的差异记不成例外，只能忽略。</p>
        <textarea v-model="reason" class="textarea" rows="2" :placeholder="asException ? '理由（必填）：为什么这里可以不照规则' : '理由（可不写）'" aria-label="忽略的理由" />
        <div class="row"><span class="spacer" /><button class="btn ghost sm" @click="panel = ''">取消</button><button class="btn primary sm" @click="apply('ignored')">忽略 {{ picked.length }} 条</button></div>
      </div>

      <div v-if="panel === 'fix' && picked.length" class="ud-panel" role="group" aria-label="交给修复">
        <p class="small">开一次<strong>只改样式的交办</strong>：在分支的最新提交上新开 <code>fix/…</code> 分支，只改样式和组件的外观属性，改动限在仓库配的路径里；改完把这几条问题按文件重查一遍。</p>
        <div class="ud-fix-grid">
          <div class="field">
            <span>仓库空间</span>
            <UiSelect v-model="fixSpace" size="sm" :options="spaceOptions" :search-at="8" aria-label="在哪个仓库改" />
          </div>
          <label class="field"><span>要修的分支</span><input v-model="fixBranch" class="input mono sm" placeholder="feat/refund-dialog" aria-label="要修的分支" /></label>
        </div>
        <textarea v-model="fixNote" class="textarea" rows="2" placeholder="补一句（可不写）：比如“禁用态的文字颜色按规范的 text-secondary 改”" aria-label="给修复的说明" />
        <p v-if="fixNow.reason" class="small ud-err" role="alert">{{ fixNow.reason }}</p>
        <p v-else-if="fixNow.skipped" class="small muted">选中的 {{ picked.length }} 条里有 {{ fixNow.skipped }} 条没有源码位置，不交出去；交 {{ fixNow.count }} 条。</p>
        <div class="row"><span class="spacer" /><button class="btn ghost sm" @click="panel = ''">取消</button><button class="btn primary sm" :disabled="!fixNow.ok || fixing || !fixBranch.trim()" @click="startFix">交给修复 · {{ fixNow.count }} 条</button></div>
      </div>
      <p v-if="started" class="ud-started small" role="status">
        <Icon name="check" :size="13" />已交给修复 {{ started.count }} 条，改在新分支 <code>{{ started.branch }}</code>。
        <a :href="`#/code/${started.runId}`">看交办</a>
        <button type="button" class="lnk" aria-label="关掉这条提示" @click="started = null">知道了</button>
      </p>

      <p v-if="!shown.length" class="muted small">没有符合筛选的问题。</p>
      <VirtualList v-else :items="rows" :item-key="(r) => r.key" :estimate="86">
        <template #default="{ item: r }">
          <div v-if="r.section" class="ud-part">
            <UiCheckbox :model-value="groupAll(sectionItems(r.section))" size="sm" :aria-label="`选中 ${r.section.label} 的 ${r.section.count} 条`" @change="(on) => toggleMany(sectionItems(r.section!), on)" />
            <div class="ud-part-t">
              <strong>{{ r.section.label }}</strong>
              <span v-if="r.section.hint" class="small muted">{{ r.section.hint }}</span>
            </div>
            <span class="spacer" />
            <span class="small muted">{{ r.section.count }} 条</span>
          </div>
          <div v-else-if="!r.f" class="ud-group" :class="{ sub: isCompare }">
            <UiCheckbox :model-value="groupAll(r.group!.items)" size="sm" :aria-label="`选中 ${r.group!.label} 的 ${r.group!.items.length} 条`" @change="(on) => toggleMany(r.group!.items, on)" />
            <strong>{{ r.group!.label }}</strong>
            <code class="small muted">{{ r.group!.rule }}</code>
            <span class="spacer" />
            <span class="badge" :class="levelTone(r.group!.level)">{{ LEVEL_LABEL[r.group!.level] }}</span>
            <span class="small muted">{{ r.group!.items.length }} 条</span>
          </div>
          <div v-else class="ud-f" :class="[r.f.status, { picked: pickedSet.has(r.f.id) }]">
            <UiCheckbox v-model="picked" :value="r.f.id" size="sm" :aria-label="`选中 ${findingPlace(r.f) || r.f.expected || r.f.rule}`" />
            <div class="ud-f-main">
              <div class="row wrap ud-f-top">
                <span class="ud-dot" :class="levelTone(r.f.level)" :title="LEVEL_LABEL[r.f.level]" />
                <template v-if="r.f.file">
                  <code class="ud-place" :title="findingPlace(r.f)">{{ findingPlace(r.f) }}</code>
                  <button type="button" class="btn ghost sm" :aria-label="`复制 ${findingPlace(r.f)}`" @click="copy(findingPlace(r.f))">复制</button>
                </template>
                <code v-else-if="r.f.node" class="ud-place" :title="r.f.node">{{ r.f.node }}</code>
                <span v-else-if="r.f.rule === 'compare.component.missing'" class="ud-place-t">{{ r.f.expected }}</span>
                <span class="spacer" />
                <button v-if="r.f.rule === 'compare.component.missing' && r.f.status === 'open' && compare?.key !== null" type="button" class="btn ghost sm" @click="pointAt(r.f)">指给它</button>
                <span v-if="r.f.status !== 'open'" class="badge" :class="{ ok: r.f.status === 'fixed' }">{{ FINDING_STATUS[r.f.status] }}</span>
              </div>
              <p v-if="r.f.rule === 'compare.component.extra'" class="small"><span class="muted">页面上多出：</span>{{ r.f.actual }}</p>
              <p v-else-if="(r.f.expected || r.f.actual) && r.f.rule !== 'compare.component.missing'" class="small ud-delta">
                <span class="muted">期望</span> <code>{{ r.f.expected ?? "—" }}</code> <span class="muted">→ 实际</span> <code>{{ r.f.actual ?? "—" }}</code><template v-if="r.f.delta !== undefined"> <span class="muted">（差 {{ r.f.delta }}）</span></template>
              </p>
              <p v-if="r.f.fix" class="small"><span class="muted">建议：</span><RichText :text="r.f.fix" /></p>
              <p v-if="r.f.note" class="small muted">备注：{{ r.f.note }}</p>
              <img v-if="r.f.shot" class="ud-f-shot" :src="shotSrc(r.f.shot)" :alt="`${findingPlace(r.f)} 的截图`" loading="lazy" />
            </div>
          </div>
        </template>
      </VirtualList>
    </template>
  </article>
</template>

<style scoped>
.err {
  color: var(--danger);
}
.ud-check {
  display: grid;
  gap: 14px;
  max-width: 980px;
  min-width: 0;
}
.ud-c-head h2 {
  font-family: var(--serif);
  font-size: 21px;
  font-weight: 650;
  overflow-wrap: anywhere;
}
.ud-c-head p {
  margin: 6px 0 0;
  gap: 4px 10px;
}
.ud-base {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
}
.ud-base-t {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.ud-filters {
  gap: 6px;
}
.ud-batch {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 7px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--panel);
}
.ud-batch.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.ud-batch .btn {
  gap: 4px;
}
.ud-why {
  margin: -8px 0 0;
}
.ud-panel {
  display: grid;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--sunken);
  min-width: 0;
}
.ud-panel p {
  margin: 0;
}
.ud-fix-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 8px 12px;
}
.ud-started,
.ud-saved {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  margin: 0;
  padding: 8px 12px;
  border-radius: var(--radius);
  background: var(--ok-soft);
}
.ud-started code {
  overflow-wrap: anywhere;
}
.ud-err {
  color: var(--danger);
  margin: 0;
}
.ud-warn {
  color: var(--warn);
}

/* 对应关系 */
.ud-pairs {
  display: grid;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  min-width: 0;
}
.ud-pairs p {
  margin: 0;
}
.ud-pairs-head {
  gap: 4px 10px;
}
.ud-pairs-head h3 {
  font-size: 14px;
  font-weight: 650;
}
.ud-used {
  justify-items: start;
}
.ud-used > .ud-used-list {
  justify-self: stretch;
}
.ud-kept,
.ud-used {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.ud-sub {
  font-weight: 600;
}
.ud-kept-list,
.ud-used-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
}
/* The kept pairs and the form below share their columns: the last one is as wide as the wider button (加一对). */
.ud-kept-list li {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) 68px;
  gap: 6px 10px;
  align-items: center;
  padding: 8px 0;
  border-bottom: 1px solid var(--line);
}
.ud-side {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.ud-side .gone {
  color: var(--ink-2);
  text-decoration: line-through;
}
.ud-node {
  min-width: 0;
  font-size: 12px;
}
.ud-arrow {
  color: var(--muted);
}
.ud-add {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) 68px;
  gap: 8px 10px;
  align-items: end;
}
.ud-add .ud-arrow {
  padding-bottom: 6px;
}
.ud-used-list {
  max-height: 320px;
  overflow-y: auto;
  border-top: 1px solid var(--line);
}
.ud-used-list li {
  display: grid;
  grid-template-columns: 13em minmax(0, 1fr);
  gap: 10px;
  padding: 5px 0;
  border-bottom: 1px solid var(--line);
  font-size: 13px;
}
.ud-how {
  color: var(--muted);
  font-size: 12px;
}
.ud-how.person {
  color: var(--accent);
}
.ud-used-pair {
  min-width: 0;
  overflow-wrap: anywhere;
}

/* the list */
.ud-part {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 18px 4px 8px;
  border-bottom: 2px solid var(--line-strong);
  min-width: 0;
}
.ud-part > :first-child {
  flex: none;
}
.ud-part-t {
  display: grid;
  gap: 1px;
  min-width: 0;
}
.ud-part-t strong {
  font-size: 14.5px;
}
.ud-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 14px 4px 6px;
  border-bottom: 1px solid var(--line-strong);
  min-width: 0;
}
.ud-group.sub {
  padding: 10px 4px 5px 14px;
  border-bottom-color: var(--line);
}
.ud-f {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 8px;
  padding: 9px 4px;
  border-bottom: 1px solid var(--line);
}
.ud-f.picked {
  background: var(--accent-soft);
}
.ud-f.fixed,
.ud-f.ignored {
  color: var(--ink-2);
}
.ud-f-main {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.ud-f-main p {
  margin: 0;
}
.ud-f-top {
  gap: 6px;
  min-width: 0;
  flex-wrap: nowrap;
}
.ud-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
  background: var(--muted);
}
.ud-dot.danger {
  background: var(--danger);
}
.ud-dot.warn {
  background: var(--warn);
}
.ud-dot.accent {
  background: var(--accent);
}
.ud-place {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
}
.ud-place-t {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13.5px;
}
.ud-delta code {
  overflow-wrap: anywhere;
}
.ud-f-shot {
  max-width: min(100%, 360px);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}
@media (max-width: 640px) {
  .ud-fix-grid,
  .ud-add {
    grid-template-columns: minmax(0, 1fr);
  }
  .ud-add .ud-arrow,
  .ud-kept-list .ud-arrow {
    display: none;
  }
  .ud-kept-list li {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .ud-kept-list li .ud-side + .ud-side {
    grid-column: 1;
  }
  .ud-used-list li {
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
  }
}
</style>
