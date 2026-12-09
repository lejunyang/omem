<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { authUrl, get, onServerEvent, post } from "../api";
import { fmt } from "../lib/time";
import {
  CHECK_KIND, checkTarget, exceptionable, FINDING_STATUS, filterFindings, findingPlace, groupFindings, LEVEL_LABEL, OUTCOME, ruleText, udPath,
  type FindingFilter, type FindingGroup, type StoredFinding, type UiCheck,
} from "../lib/uidesign";
import { toast } from "../store";
import Icon from "./Icon.vue";
import RichText from "./RichText.vue";
import Skeleton from "./Skeleton.vue";
import UiCheckbox from "./UiCheckbox.vue";
import UiSelect from "./UiSelect.vue";
import VirtualList from "./VirtualList.vue";

/**
 * One interface check (docs/v2/ui-design.md §8.5): its findings grouped by rule, errors first, each with
 * where it is (`文件:行` to copy, or the element's selector), what was expected and found, the suggested
 * fix. Several can be picked and marked fixed, ignored (optionally written down as a spec exception,
 * which proposes one on the spec) or opened again; filters by status, level and rule.
 */
const props = defineProps<{ id: string }>();
const check = ref<UiCheck | null>(null);
const findings = ref<StoredFinding[]>([]);
const failed = ref("");
let seq = 0;
async function load() {
  const my = ++seq;
  try {
    const r = await get<{ check: UiCheck; findings: StoredFinding[] }>(`/api/uidesign/checks/${encodeURIComponent(props.id)}`);
    if (my !== seq) return;
    check.value = r.check;
    findings.value = r.findings;
    failed.value = "";
    const ids = new Set(r.findings.map((f) => f.id));
    picked.value = picked.value.filter((x) => ids.has(x));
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
onBeforeUnmount(() => { ++seq; off(); clearTimeout(timer); });

const filter = ref<FindingFilter>({ status: "open", level: "", rule: "" });
watch(() => props.id, () => { filter.value = { status: "open", level: "", rule: "" }; picked.value = []; });
const shown = computed(() => filterFindings(findings.value, filter.value));
const groups = computed(() => groupFindings(shown.value));
type Row = { key: string; group: FindingGroup; f?: StoredFinding };
const rows = computed<Row[]>(() => groups.value.flatMap((g) => [{ key: `g:${g.rule}`, group: g }, ...g.items.map((f) => ({ key: f.id, group: g, f }))]));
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
const groupAll = (g: FindingGroup) => g.items.every((f) => pickedSet.value.has(f.id));
function toggleGroup(g: FindingGroup, on: boolean) {
  const ids = g.items.map((f) => f.id);
  picked.value = on ? [...new Set([...picked.value, ...ids])] : picked.value.filter((x) => !ids.includes(x));
}
const allShown = computed(() => shown.value.length > 0 && shown.value.every((f) => pickedSet.value.has(f.id)));
const toggleAll = (on: boolean) => (picked.value = on ? shown.value.map((f) => f.id) : []);
const pickedFindings = computed(() => findings.value.filter((f) => pickedSet.value.has(f.id)));

const ignoring = ref(false);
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
    ignoring.value = false;
    asException.value = false;
    reason.value = "";
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`已复制 ${text}`, "ok");
  } catch {
    toast("复制失败，请手动选中复制", "error");
  }
}
const target = computed(() => (check.value ? checkTarget(check.value) : null));
const shotSrc = (s: string) => (s.startsWith("/api/") ? authUrl(s) : s);
const levelTone = (l: string) => (l === "error" ? "danger" : l === "warn" ? "warn" : "accent");
</script>

<template>
  <Skeleton v-if="!check && !failed" variant="text" :rows="8" />
  <div v-else-if="failed" class="card pad err" role="alert">{{ failed }}</div>
  <article v-else-if="check && target" class="ud-check">
    <header class="ud-c-head">
      <h2>{{ CHECK_KIND[check.kind] }}检查 · <span :title="target.title">{{ target.text }}</span></h2>
      <p class="row wrap small">
        <span class="badge" :class="OUTCOME[check.outcome].tone">{{ OUTCOME[check.outcome].label }}</span>
        <span class="muted">{{ fmt(check.createdAt, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) }}</span>
        <span v-if="check.scene" class="muted">场景 {{ check.scene }}</span>
        <span v-if="check.spec" class="muted">规范 <router-link :to="udPath('specs', check.spec)">{{ check.spec }}</router-link></span>
        <span class="muted">错误 {{ check.summary.error }} · 提醒 {{ check.summary.warn }}{{ check.summary.design ? ` · 规范要改 ${check.summary.design}` : "" }}{{ check.summary.ignored ? ` · 忽略 ${check.summary.ignored}` : "" }}{{ check.summary.files !== undefined ? ` · ${check.summary.files} 个文件` : "" }}{{ check.summary.nodes !== undefined ? ` · ${check.summary.nodes} 个元素` : "" }}</span>
        <a v-if="target.link" :href="target.link">看{{ target.link.startsWith("#/code") ? "交办" : "运行" }}</a>
      </p>
      <p v-if="check.summary.note" class="small muted">{{ check.summary.note }}</p>
    </header>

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
          <button class="btn sm" :class="{ on: ignoring }" :aria-expanded="ignoring" @click="ignoring = !ignoring">忽略…</button>
          <button class="btn ghost sm" @click="apply('open')">重新打开</button>
        </template>
      </div>
      <div v-if="ignoring && picked.length" class="ud-ignore">
        <UiCheckbox v-model="asException" size="sm" :disabled="!exceptionOk">记成例外（给规范提一条例外，等改规范的人接受）</UiCheckbox>
        <p v-if="!exceptionOk" class="small muted">选中的有对照检查的问题，对照的差异记不成例外，只能忽略。</p>
        <textarea v-model="reason" class="textarea" rows="2" :placeholder="asException ? '理由（必填）：为什么这里可以不照规则' : '理由（可不写）'" aria-label="忽略的理由" />
        <div class="row"><span class="spacer" /><button class="btn ghost sm" @click="ignoring = false">取消</button><button class="btn primary sm" @click="apply('ignored')">忽略 {{ picked.length }} 条</button></div>
      </div>

      <p v-if="!shown.length" class="muted small">没有符合筛选的问题。</p>
      <VirtualList v-else :items="rows" :item-key="(r) => r.key" :estimate="86">
        <template #default="{ item: r }">
          <div v-if="!r.f" class="ud-group">
            <UiCheckbox :model-value="groupAll(r.group)" size="sm" :aria-label="`选中 ${r.group.label} 的 ${r.group.items.length} 条`" @change="(on) => toggleGroup(r.group, on)" />
            <strong>{{ r.group.label }}</strong>
            <code class="small muted">{{ r.group.rule }}</code>
            <span class="spacer" />
            <span class="badge" :class="levelTone(r.group.level)">{{ LEVEL_LABEL[r.group.level] }}</span>
            <span class="small muted">{{ r.group.items.length }} 条</span>
          </div>
          <div v-else class="ud-f" :class="[r.f.status, { picked: pickedSet.has(r.f.id) }]">
            <UiCheckbox v-model="picked" :value="r.f.id" size="sm" :aria-label="`选中 ${findingPlace(r.f)}`" />
            <div class="ud-f-main">
              <div class="row wrap ud-f-top">
                <span class="ud-dot" :class="levelTone(r.f.level)" :title="LEVEL_LABEL[r.f.level]" />
                <template v-if="r.f.file">
                  <code class="ud-place" :title="findingPlace(r.f)">{{ findingPlace(r.f) }}</code>
                  <button type="button" class="btn ghost sm" :aria-label="`复制 ${findingPlace(r.f)}`" @click="copy(findingPlace(r.f))">复制</button>
                </template>
                <code v-else-if="r.f.node" class="ud-place" :title="r.f.node">{{ r.f.node }}</code>
                <span class="spacer" />
                <span v-if="r.f.status !== 'open'" class="badge" :class="{ ok: r.f.status === 'fixed' }">{{ FINDING_STATUS[r.f.status] }}</span>
              </div>
              <p v-if="r.f.expected || r.f.actual" class="small ud-delta">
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
.ud-ignore {
  display: grid;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--sunken);
}
.ud-ignore p {
  margin: 0;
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
.ud-delta code {
  overflow-wrap: anywhere;
}
.ud-f-shot {
  max-width: min(100%, 360px);
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
}
</style>
