<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { authUrl, get, onServerEvent, post } from "../../../api";
import { confirmDialog, promptDialog } from "../../../lib/dialog";
import { fmt } from "../../../lib/time";
import {
  CARRIER, CHECK_KIND, migratedTarget, migrationCheck, OUTCOME, paramOf, PROTO_STATUS, protoActions, stageCount, STAGES, udPath, versionOptions, withParam,
  type ProtoDetail, type ProtoScene, type ProtoVersion, type UiCheck,
} from "../lib/uidesign";
import { relTime, state, toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import Markdown from "../../../ui/Markdown.vue";
import MonoLine from "../../../ui/MonoLine.vue";
import RichText from "../../../ui/RichText.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiDesignComments from "./UiDesignComments.vue";
import UiDesignPromotions from "./UiDesignPromotions.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";

/**
 * One prototype (docs/v2/loops/ui-design.md §6, §7): where it stands and its four completion stages, the
 * versions (each with its note, checks and scenes), the picked version and scene — its screenshot, the
 * preview opened with a one-time ticket, a link for people without an account — the comments there, and
 * the delivery package once a version is confirmed. Buttons follow what the server says the viewer may do.
 */
const props = defineProps<{ id: string }>();
const route = useRoute();
const router = useRouter();
const p = ref<ProtoDetail | null>(null);
const failed = ref("");
const submitting = ref(false);
const comparisons = ref(0);
let seq = 0;
let mounted = true;
async function load() {
  const my = ++seq;
  try {
    const d = await get<ProtoDetail>(`/api/uidesign/protos/${encodeURIComponent(props.id)}`);
    if (my === seq) (p.value = d), (failed.value = "");
  } catch (e) {
    if (my === seq) failed.value = (e as Error).message;
  }
}
void load();
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  if (e.type === "changed" && e.entity === "uidesign-check") comparisons.value++;
  if (e.type === "run" || e.type === "ask" || (e.type === "changed" && e.entity.startsWith("uidesign"))) {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 900);
  }
});
onBeforeUnmount(() => { mounted = false; ++seq; off(); clearTimeout(timer); });

const versions = computed(() => [...(p.value?.versions ?? [])].sort((a, b) => b.seq - a.seq));
/** The version and scene picked (`?v=2&scene=empty`); the latest and its first scene otherwise. */
const version = computed<ProtoVersion | null>(() => {
  const want = Number(route.query.v);
  return versions.value.find((v) => v.seq === want) ?? versions.value[0] ?? null;
});
const sceneName = computed<string | null>(() => {
  const list = version.value?.scenes ?? [];
  const want = typeof route.query.scene === "string" ? route.query.scene : "";
  return list.find((s) => s.name === want)?.name ?? list[0]?.name ?? null;
});
const scene = computed<ProtoScene | null>(() => version.value?.scenes.find((s) => s.name === sceneName.value) ?? null);
const pick = (v: number, s?: string | null) => void router.replace({ query: { ...route.query, v: String(v), ...(s ? { scene: s } : { scene: undefined }) } });
const sceneLabel = (s: ProtoScene) => (s.option ? `${s.option} · ${s.title || s.name}` : s.title || s.name);
const sceneOptions = computed(() => (version.value?.scenes ?? []).map((s) => ({ value: s.name, label: sceneLabel(s), title: s.path })));
/** The latest version shows several ways side by side: it is picked from, not confirmed. */
const sideOptions = computed(() => versionOptions(p.value?.versions.find((v) => v.seq === p.value!.version)));

const acts = computed(() => (p.value ? protoActions(p.value, p.value.progress) : null));
const stageLabel = (s: string) => STAGES.find((x) => x.stage === s)?.label ?? s;
/** A person as the viewer reads them: “你”, or the name the server gave for whoever started it or designs it. */
const who = (id: string | null | undefined, name?: string | null) => {
  if (!id) return "";
  if (id === state.me?.id || (!state.me && id === "owner")) return "你";
  return name ?? (id === p.value?.createdBy ? p.value.createdByName : id === p.value?.designer ? p.value.designerName : null) ?? id;
};

/** A POST may return after a newer server event. Fetch the current state, including the prototype's own run id. */
async function submit(action: "confirm" | "drop" | "promote" | "stage", body: object, message: string) {
  if (!mounted || submitting.value) return;
  submitting.value = true;
  try {
    const result = await post<{ runId?: string }>(`/api/uidesign/protos/${encodeURIComponent(props.id)}/${action}`, body);
    if (mounted) toast(message, "ok", action === "promote" && result.runId ? `#/code/${result.runId}` : undefined);
  } catch (e) {
    if (mounted) toast((e as Error).message, "error");
  } finally {
    if (mounted) await load();
    if (mounted) submitting.value = false;
  }
}

async function confirmVersion() {
  const v = p.value!;
  const ok = await confirmDialog(`确认第 ${v.version} 版？`, { message: "确认后它就是开发和走查的基准。之前的交办和依据都会保留，这一版单独记录完成度。", okText: "确认这一版" });
  if (ok) await submit("confirm", { version: v.version }, `第 ${v.version} 版已确认`);
}
async function drop() {
  const reason = await promptDialog("放弃这个原型？", { message: "处理者停下，预览关掉，工作区还回去；批注和版本都留着。可以写一句为什么。", placeholder: "原因（可不写）", okText: "放弃", danger: true });
  if (reason !== null) await submit("drop", reason.trim() ? { reason: reason.trim() } : {}, "原型已放弃");
}
/** Keep the version and previous work that were visible when the dialog opened. */
const expected = (v: ProtoDetail) => ({ version: v.confirmedVersion, attempt: v.progress.attempt, promoteRunId: v.progress.promote?.runId });
async function promote() {
  const current = p.value;
  if (!current || !acts.value?.promote) return;
  const r = await promptDialog(`把第 ${current.version} 版转成正式代码`, {
    message: "按这一版的交付包从主干新开分支，拆掉演示依赖、接真实接口，再检查和评审。之前的交办和完成度保留在转正记录里。",
    fields: [{ id: "note", label: "补充要求（可不写）", value: "" }, { id: "branch", label: "分支名（可不写，默认按交办起名）", value: "", line: true }],
    okText: "开始交办",
  });
  if (r) await submit("promote", {
    ...expected(current), ...(r.note?.trim() ? { note: r.note.trim() } : {}), ...(r.branch?.trim() ? { branch: r.branch.trim() } : {}),
  }, `第 ${current.version} 版的转正交办已开始`);
}
async function confirmStage() {
  const current = p.value;
  const next = acts.value?.stage;
  if (!next || !current) return;
  const note = await promptDialog(`确认第 ${current.confirmedVersion} 版“${stageLabel(next)}”`, { message: "写一句确认依据，比如联调结果或上线检查记录。关联了事项时，也会记进时间线。", placeholder: "比如预发联调过了退款、部分退款两种单", okText: "确认这一档" });
  if (note === null) return;
  if (!note.trim()) return toast("要写一句说明", "error");
  await submit("stage", { ...expected(current), stage: next, note: note.trim() }, `已记下“${stageLabel(next)}”`);
}

/** Open the picked scene as oneself: a one-time ticket (60 s) in its address. */
async function openPreview(s: ProtoScene) {
  if (!p.value?.previewId) return;
  // Opened at once (a window opened after the request is a popup the browser may block), pointed at the page when the ticket comes.
  const w = window.open("about:blank", "_blank");
  try {
    const r = await post<{ url: string }>(`/api/previews/${encodeURIComponent(p.value.previewId)}/ticket`);
    const t = paramOf(r.url, "t");
    const target = s.url && t ? withParam(s.url, "t", t) : r.url;
    if (w) {
      w.opener = null;
      w.location.href = target;
    } else window.location.href = target;
  } catch (e) {
    w?.close();
    toast((e as Error).message, "error");
  }
}
/** A key link for people without an account: they can look and comment, not confirm. */
async function copyKeyLink(s: ProtoScene) {
  if (!p.value?.previewId) return;
  try {
    const r = await post<{ url: string }>(`/api/previews/${encodeURIComponent(p.value.previewId)}/keys`, { label: `原型「${p.value.title}」`.slice(0, 80) });
    const k = paramOf(r.url, "k");
    const link = s.url && k ? withParam(s.url, "k", k) : r.url;
    await navigator.clipboard.writeText(link);
    toast("链接已复制：没有账号的人用它能看和批注，不能确认版本", "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

/** The checks kept for the picked version's run (page and source checks), to go to the check page. */
const checks = ref<UiCheck[]>([]);
watch(() => version.value?.runId, async (run) => {
  checks.value = [];
  if (!run) return;
  const r = await get<{ checks: UiCheck[] }>(`/api/uidesign/checks?run=${encodeURIComponent(run)}&limit=50`).catch(() => ({ checks: [] }));
  if (version.value?.runId === run) checks.value = r.checks;
}, { immediate: true });

/**
 * After it became production code (`migrated`), the host compared each scene of the confirmed version with
 * the production page (src/loops/uidesign/compare-migrated.ts): the newest such check of each scene.
 */
const migratedChecks = ref<{ scene: ProtoScene; check: UiCheck | null }[] | null>(null);
const confirmedScenes = computed(() => (p.value?.confirmedVersion ? p.value.versions.find((v) => v.seq === p.value!.confirmedVersion)?.scenes ?? [] : []));
const currentWork = computed(() => p.value?.progress.history?.find(h => h.version === p.value?.confirmedVersion)?.jobs[0]);
watch(() => (p.value && stageCount(p.value.stage) >= 2 && currentWork.value?.runId
  ? `${p.value.id}:${p.value.confirmedVersion}:${currentWork.value.runId}:${comparisons.value}` : null), async (key, _, invalidate) => {
  migratedChecks.value = null;
  const work = currentWork.value?.runId;
  if (!key || !work || !p.value?.confirmedVersion) return;
  const { id, confirmedVersion } = p.value;
  let stale = false;
  invalidate(() => { stale = true; });
  const list = await Promise.all(confirmedScenes.value.map(async (scene) => {
    const query = new URLSearchParams({ work, target: migratedTarget(id, scene.name), kind: "compare", limit: "1" });
    const r = await get<{ checks: UiCheck[] }>(`/api/uidesign/checks?${query}`).catch(() => ({ checks: [] as UiCheck[] }));
    return { scene, check: migrationCheck(r.checks[0], id, confirmedVersion, scene.name, work) };
  }));
  if (!stale) migratedChecks.value = list;
}, { immediate: true });

const quickLine = (v: ProtoVersion) => (v.checks.quick ? `${v.checks.quick.ok ? "通过" : "没过"}（${v.checks.quick.command}，${Math.round(v.checks.quick.ms / 1000)} 秒）` : "没配快速检查");
const lintLine = (v: ProtoVersion) => ("skipped" in v.checks.lint ? `没查：${v.checks.lint.skipped}` : `${v.checks.lint.errors} 个错误、${v.checks.lint.warns} 个提醒（${v.checks.lint.files} 个文件）`);
const sceneLine = (v: ProtoVersion) => `${v.checks.scenes.opened} / ${v.checks.scenes.total} 个能打开${v.checks.scenes.failed ? `，${v.checks.scenes.failed} 个打不开` : ""}${v.checks.scenes.unchecked ? `，${v.checks.scenes.unchecked} 个没查` : ""}`;
const pageLine = (v: ProtoVersion) => (v.checks.pages.captured ? `${v.checks.pages.captured} 个场景查过：${v.checks.pages.errors} 个错误、${v.checks.pages.warns} 个提醒` : v.checks.pages.note ?? "没有页面快照");
const shortSummary = (v: ProtoVersion) => {
  const errs = ("skipped" in v.checks.lint ? 0 : v.checks.lint.errors) + v.checks.pages.errors;
  const bits = [v.checks.quick && !v.checks.quick.ok ? "快速检查没过" : "", errs ? `${errs} 个错误` : "", v.checks.scenes.failed ? `${v.checks.scenes.failed} 个场景打不开` : ""].filter(Boolean);
  return bits.length ? bits.join("、") : "检查都过了";
};
const showRequest = ref(false);
const showPackage = ref(false);
</script>

<template>
  <Skeleton v-if="!p && !failed" variant="text" :rows="8" />
  <div v-else-if="failed" class="card pad err" role="alert">{{ failed }}</div>
  <article v-else-if="p" class="ud-proto">
    <header class="ud-p-head">
      <div class="ud-p-title">
        <h2>{{ p.title }}</h2>
        <p class="row wrap small ud-p-facts">
          <span class="badge" :class="PROTO_STATUS[p.status].tone">{{ PROTO_STATUS[p.status].label }}</span>
          <span class="badge">{{ CARRIER[p.carrier] }}</span>
          <span v-if="p.version" class="muted">第 {{ p.version }} 版{{ p.confirmedVersion && p.confirmedVersion !== p.version ? ` · 已确认第 ${p.confirmedVersion} 版` : "" }}</span>
          <span class="muted">{{ who(p.createdBy, p.createdByName) }}发起{{ p.designer ? ` · 设计 ${who(p.designer, p.designerName)}` : "" }} · {{ relTime(p.updatedAt) }}更新</span>
          <span v-if="p.busy" class="badge accent">处理者在改</span>
        </p>
        <p class="row wrap small ud-p-links">
          <a v-if="p.itemId" :href="`#/items/${p.itemId}`">事项：{{ p.itemTitle ?? "打开" }}</a>
          <router-link v-if="p.briefId" :to="udPath('briefs', p.briefId)">来自简报</router-link>
          <a v-if="p.runId" :href="`#/runs/${p.runId}`">最近一轮</a>
          <MonoLine class="ud-branch" :text="p.branch" copy />
        </p>
      </div>
      <div v-if="acts" class="row wrap ud-p-acts">
        <button v-if="acts.confirm && !sideOptions.length" class="btn primary sm" :disabled="submitting" @click="confirmVersion">确认第 {{ p.version }} 版</button>
        <button v-if="acts.promote" class="btn primary sm" :disabled="submitting" @click="promote">把第 {{ p.version }} 版转成正式代码</button>
        <button v-if="acts.stage" class="btn sm" :disabled="submitting" @click="confirmStage">确认“{{ stageLabel(acts.stage) }}”</button>
        <button v-if="acts.drop" class="btn ghost sm danger" :disabled="submitting" @click="drop">放弃</button>
      </div>
    </header>

    <!-- Four completion stages: a thin bar each. -->
    <section v-if="p.confirmedVersion || p.stage" class="ud-stages" aria-label="完成度">
      <div v-for="s in p.progress.steps" :key="s.stage" class="ud-stage" :class="{ done: s.done, next: p.progress.next === s.stage }">
        <i />
        <span class="small">{{ s.stage === "confirmed" && p.confirmedVersion ? `第 ${p.confirmedVersion} 版确认` : s.label }}</span>
        <span v-if="s.record" class="small muted ellipsis" :title="s.record.note ?? ''">{{ s.record.byName ?? s.record.by }} · {{ fmt(s.record.at, { month: "numeric", day: "numeric" }) }}{{ s.record.note ? ` · ${s.record.note}` : "" }}</span>
        <span v-else-if="s.stage === 'migrated' && currentWork" class="small muted">{{ currentWork.status }}</span>
        <span v-else class="small muted">{{ p.progress.next === s.stage ? (s.stage === "migrated" ? "转正交办评审通过后记" : "下一档，由人确认") : "还没到" }}</span>
      </div>
    </section>

    <UiDesignPromotions v-if="p.progress.history?.length" :history="p.progress.history" :confirmed="p.confirmedVersion" />

    <!-- 转正后的自动对照: each scene of the confirmed version against the production page. -->
    <section v-if="migratedChecks" class="ud-migrated" aria-labelledby="ud-migrated-h">
      <h3 id="ud-migrated-h">转正后的对照 <span class="small muted">· 正式代码的页面对着第 {{ p.confirmedVersion }} 版</span></h3>
      <p v-if="!migratedChecks.some((m) => m.check)" class="small muted">还没有对照结果：确认的版本没有存页面快照、这台机器采不了页面，或正式代码的预览没起来时不会对照，原因写在原型的会话里。</p>
      <ul v-else class="ud-migrated-list">
        <li v-for="m in migratedChecks" :key="m.scene.name">
          <span class="ud-m-scene">{{ m.scene.title || m.scene.name }}</span>
          <template v-if="m.check">
            <span class="badge" :class="OUTCOME[m.check.outcome].tone">{{ OUTCOME[m.check.outcome].label }}</span>
            <span class="small" :class="{ 'ud-bad': m.check.summary.error }">{{ m.check.summary.error }} 个错误</span>
            <span class="small muted">{{ m.check.summary.warn }} 个提醒</span>
            <router-link class="small" :to="udPath('checks', m.check.id)">看对照</router-link>
          </template>
          <span v-else class="small muted">{{ m.scene.probe ? "没有对照" : "这个场景没有页面快照，没有对照" }}</span>
        </li>
      </ul>
    </section>

    <section class="ud-request">
      <button type="button" class="lnk small" :aria-expanded="showRequest" @click="showRequest = !showRequest">原始需求{{ showRequest ? " · 收起" : " · 展开" }}</button>
      <Markdown v-if="showRequest" :source="p.request" :space="p.spaceId" compact />
    </section>

    <p v-if="!versions.length" class="ud-wait muted">{{ p.status === "dropped" ? "放弃前还没有交过版本。" : "处理者在做第一版，交了以后这里会出现版本、场景截图和检查结果。" }}</p>
    <div v-else class="ud-p-body">
      <!-- Versions, newest first -->
      <ol class="ud-versions" aria-label="版本">
        <li v-for="v in versions" :key="v.id">
          <button type="button" class="ud-ver" :class="{ on: v.seq === version?.seq }" :aria-current="v.seq === version?.seq ? 'true' : undefined" @click="pick(v.seq)">
            <span class="row ud-ver-top">
              <strong>第 {{ v.seq }} 版</strong>
              <span v-if="v.confirmedAt" class="badge ok">已确认</span>
              <span v-else-if="v.failing" class="badge danger">有没过的检查</span>
              <span class="spacer" />
              <span class="small muted">{{ relTime(v.createdAt) }}</span>
            </span>
            <RichText :text="v.note" :lines="2" class="small" />
            <span class="small muted">{{ shortSummary(v) }} · {{ v.scenes.length }} 个场景</span>
          </button>
        </li>
      </ol>

      <p v-if="sideOptions.length && p.status !== 'dropped'" class="small ud-side-note">
        <Icon name="layers" :size="13" />第 {{ p.version }} 版并排放着 {{ sideOptions.length }} 种做法（{{ sideOptions.join("、") }}），先选一种：{{ p.briefId ? "设计同学在简报的卡片上选" : "对助手说留哪一种" }}。选定后处理者收敛成那一种，那一版再确认。
      </p>
      <div v-if="version" class="ud-ver-detail">
        <div class="row wrap ud-scene-pick">
          <UiSegmented v-if="sceneOptions.length > 1" :model-value="sceneName ?? ''" size="sm" :options="sceneOptions" aria-label="场景" @change="(s) => pick(version!.seq, s)" />
          <span v-else-if="scene" class="small muted">场景：{{ sceneLabel(scene) }}</span>
          <span v-else class="small muted">这一版没有场景</span>
        </div>

        <div v-if="scene" class="ud-scene">
          <figure class="ud-shot">
            <img v-if="scene.shot" :src="authUrl(scene.shot.url)" :alt="`第 ${version.seq} 版“${scene.title || scene.name}”的截图`" loading="lazy" />
            <figcaption v-else class="small muted">{{ scene.opened === false ? `打不开：${scene.note ?? ""}` : "这一版这个场景没有截图（这台机器上没有页面快照，或截图失败）" }}</figcaption>
          </figure>
          <div class="ud-scene-side">
            <code class="small ud-path" :title="scene.path">{{ scene.path }}</code>
            <p v-if="scene.opened === false" class="small ud-bad">打不开{{ scene.status ? `（${scene.status}）` : "" }}：{{ scene.note }}</p>
            <p v-if="scene.page" class="small">
              <router-link v-if="scene.page.check" :to="udPath('checks', scene.page.check)">页面检查</router-link><template v-else>页面检查</template>：{{ scene.page.errors }} 个错误、{{ scene.page.warns }} 个提醒（{{ scene.page.nodes }} 个元素）<template v-if="scene.page.top.length">；最多的是 {{ scene.page.top.join("、") }}</template>
            </p>
            <p v-if="scene.probe" class="small muted ud-probe"><Icon name="layers" :size="13" />有页面快照{{ version.confirmedAt ? "：转正后和正式页面对照时用它作基准" : "：这一版确认后可以作对照的基准" }}</p>
            <div class="row wrap">
              <button class="btn sm" :disabled="!p.previewId || p.status === 'dropped'" @click="openPreview(scene)"><Icon name="external" :size="14" />打开预览</button>
              <button class="btn ghost sm" :disabled="!p.previewId || p.status === 'dropped'" @click="copyKeyLink(scene)"><Icon name="link" :size="14" />复制给没有账号的人的链接</button>
            </div>
            <p v-if="!p.previewId" class="small muted">这个原型还没有预览。</p>
            <p v-else-if="!scene.url" class="small muted">这台 omem 没有配预览端口，预览只能本人经 omem peer open 打开。</p>
          </div>
        </div>

        <section class="ud-ver-checks">
          <h3>第 {{ version.seq }} 版的检查</h3>
          <dl>
            <dt>快速检查</dt><dd :class="{ bad: version.checks.quick && !version.checks.quick.ok }">{{ quickLine(version) }}</dd>
            <dt>源码检查</dt><dd :class="{ bad: !('skipped' in version.checks.lint) && version.checks.lint.errors }">{{ lintLine(version) }}</dd>
            <dt>场景</dt><dd :class="{ bad: version.checks.scenes.failed }">{{ sceneLine(version) }}</dd>
            <dt>页面检查</dt><dd :class="{ bad: version.checks.pages.errors }">{{ pageLine(version) }}</dd>
          </dl>
          <ul v-if="checks.length" class="ud-check-links">
            <li v-for="c in checks" :key="c.id">
              <router-link :to="udPath('checks', c.id)">{{ CHECK_KIND[c.kind] }}检查{{ c.scene ? ` · ${c.scene}` : "" }}</router-link>
              <span class="badge" :class="OUTCOME[c.outcome].tone">{{ OUTCOME[c.outcome].label }}</span>
              <span class="small muted">错误 {{ c.summary.error }} · 提醒 {{ c.summary.warn }}</span>
            </li>
          </ul>
          <p class="small muted">{{ version.files.length }} 个文件有改动 · 提交 <code>{{ version.commit.slice(0, 10) }}</code>{{ version.confirmedAt ? ` · ${who(version.confirmedBy)}于 ${fmt(version.confirmedAt, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} 确认` : "" }}</p>
        </section>

        <UiDesignComments
          :proto-id="p.id"
          :version="version.seq"
          :scene="sceneName"
          :scene-label="scene?.title || sceneName"
          :latest="p.version"
          :dropped="p.status === 'dropped'"
          :can-hand-off="!!acts?.handOff"
          :busy="!!acts?.handOffBusy"
          @handed="load"
        />
      </div>
    </div>

    <section v-if="p.packageText" class="ud-package">
      <button type="button" class="lnk" :aria-expanded="showPackage" @click="showPackage = !showPackage">第 {{ p.confirmedVersion }} 版的交付包{{ showPackage ? " · 收起" : " · 展开" }}</button>
      <Markdown v-if="showPackage" :source="p.packageText" :space="p.spaceId" compact :linkify="false" />
    </section>
  </article>
</template>

<style scoped>
.err {
  color: var(--danger);
}
.ud-proto {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
  max-width: 1100px;
  min-width: 0;
}
.ud-p-head {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  flex-wrap: wrap;
}
.ud-p-title {
  flex: 1;
  min-width: 260px;
  display: grid;
  gap: 6px;
}
.ud-p-title h2 {
  font-family: var(--serif);
  font-size: 22px;
  font-weight: 650;
  overflow-wrap: anywhere;
}
.ud-p-facts,
.ud-p-links {
  margin: 0;
  gap: 4px 10px;
}
.ud-branch {
  max-width: 280px;
  min-width: 0;
}
.ud-p-acts {
  gap: 6px;
}
.ud-stages {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}
.ud-stage {
  display: grid;
  gap: 3px;
  min-width: 0;
}
.ud-stage i {
  height: 4px;
  border-radius: 2px;
  background: var(--line-strong);
}
.ud-stage.done i {
  background: var(--ok);
}
.ud-stage.next i {
  background: var(--accent);
  opacity: 0.45;
}
.ud-migrated {
  display: grid;
  gap: 6px;
  padding: 10px 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
}
.ud-migrated h3 {
  font-size: 14px;
  font-weight: 650;
}
.ud-migrated p {
  margin: 0;
}
.ud-migrated-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 4px;
}
.ud-migrated-list li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  min-width: 0;
}
.ud-side-note {
  display: flex;
  gap: 6px;
  align-items: baseline;
  margin: 0 0 12px;
  padding: 8px 12px;
  border-radius: var(--radius);
  background: var(--sunken);
  overflow-wrap: anywhere;
}
.ud-m-scene {
  min-width: 6em;
  font-size: 13.5px;
}
.ud-probe {
  display: flex;
  align-items: center;
  gap: 4px;
}
.ud-request {
  display: grid;
  gap: 6px;
  justify-items: start;
}
.ud-request > :deep(.prose) {
  justify-self: stretch;
}
.ud-wait {
  padding: 24px 0;
}
.ud-p-body {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  gap: 20px;
  align-items: start;
}
.ud-versions {
  list-style: none;
  margin: 0;
  padding: 0 0 0 10px;
  display: grid;
  gap: 2px;
  border-left: 2px solid var(--line);
}
.ud-ver {
  width: 100%;
  text-align: left;
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
  min-width: 0;
}
.ud-ver:hover {
  background: var(--hover);
}
.ud-ver.on {
  background: var(--accent-soft);
}
.ud-ver-top {
  gap: 6px;
}
.ud-ver-detail {
  display: grid;
  gap: 16px;
  min-width: 0;
}
.ud-scene {
  display: grid;
  grid-template-columns: minmax(0, 1.6fr) minmax(220px, 1fr);
  gap: 16px;
  align-items: start;
}
.ud-shot {
  margin: 0;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--sunken);
  min-height: 160px;
  display: grid;
  place-items: center;
  overflow: hidden;
}
.ud-shot img {
  width: 100%;
  display: block;
}
.ud-shot figcaption {
  padding: 20px;
  text-align: center;
}
.ud-scene-side {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.ud-scene-side p {
  margin: 0;
}
.ud-path {
  overflow-wrap: anywhere;
}
.ud-bad,
.ud-ver-checks dd.bad {
  color: var(--danger);
}
.ud-ver-checks {
  display: grid;
  gap: 8px;
}
.ud-ver-checks h3 {
  font-size: 14px;
  font-weight: 650;
}
.ud-ver-checks dl {
  display: grid;
  grid-template-columns: 5.5em minmax(0, 1fr);
  gap: 4px 10px;
  margin: 0;
  font-size: 13px;
}
.ud-ver-checks dt {
  color: var(--muted);
}
.ud-ver-checks dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.ud-check-links {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 4px;
}
.ud-check-links li {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.ud-package {
  display: grid;
  gap: 8px;
  justify-items: start;
  border-top: 1px solid var(--line);
  padding-top: 14px;
}
.ud-package > :deep(.prose) {
  justify-self: stretch;
  max-width: 760px;
}
@media (max-width: 1100px) {
  .ud-scene {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 900px) {
  .ud-p-body {
    grid-template-columns: minmax(0, 1fr);
  }
  .ud-versions {
    max-height: 240px;
    overflow-y: auto;
  }
}
@media (max-width: 560px) {
  .ud-stages {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
