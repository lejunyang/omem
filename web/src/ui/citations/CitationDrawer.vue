<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { authUrl, get, type Memory } from "../../api";
import { fmtTime, memoryKindLabel, openCitation, state, statusLabel, toast, type CitationTarget } from "../../store";
import ChatView from "../../modules/sources/components/ChatView.vue";
import CodeView from "../../modules/sources/components/CodeView.vue";
import Icon from "../Icon.vue";
import { accessKey } from "../../lib/caps";
import { lineRoute, resolveReference, unavailable, type RecordRef } from "../../lib/cite-click";
import CopyReference from "./CopyReference.vue";
import { pageHref, pageRoute } from "../../lib/wiki-references";
import ProfileFactRow from "../../modules/profiles/components/ProfileFactRow.vue";
import { profileAspect } from "../../modules/profiles/lib/findings";
import Markdown from "../Markdown.vue";
import MemoryText from "../../modules/memory/components/MemoryText.vue";
import Skeleton from "../Skeleton.vue";
import UiSegmented from "../UiSegmented.vue";
import { readsAsDocument } from "../../modules/sources/lib/sources";
import { citedDocumentParts } from "../../lib/cited-document";
import { citeCommit, citeNotice, citeSpan, type CiteView } from "../../lib/cite-state";
import { refWords } from "../../lib/refs";
import { proposalQuery } from "../../modules/improve/lib/proposals";

const router = useRouter();
const route = useRoute();
const LIVE_ID = /^fed_[a-f0-9]{24}$/;
type Online = { id: string; peer: string; title: string; lines: number; text: string; lineStart: number; lineEnd: number; updatedAt: string };
const online = ref<Online | null>(null);
// Channel links come back to this service for login and a fresh read. No public share or cached text.
watch([() => route.query.citation, () => state.me?.id], ([id, user]) => {
  if (!user || typeof id !== "string" || !LIVE_ID.test(id)) return;
  const from = Number(route.query.from) || undefined, to = Number(route.query.to) || from;
  openCitation({ kind: "source", id, from, to }, true);
}, { immediate: true });
const top = computed<CitationTarget | undefined>(() => state.trail[state.trail.length - 1]);
const loading = ref(false);
const expanding = ref(false);
const error = ref("");
const source = ref<any>(null);
const memory = ref<{ memory: Memory; history: Memory[] } | null>(null);
const message = ref<any>(null);
const page = ref<any>(null);
const record = ref<RecordRef | null>(null);
const section = computed(() => top.value?.kind === "page" ? top.value.fragment : undefined);
const file = ref<{ lines?: string[]; binary?: "image" | "large" | "other"; size: number; from: string; space: string; path: string; sourceId?: string } | null>(null);
/**
 * A material shared into a space (`src:<entryId>`, src/context/sources/shared/): read through the entry
 * (`GET /api/source-entries/:id/text`), the original's current text with its own line numbers and nothing
 * of where the original lives. The share proposal it came from (`proposalId`) is its public origin.
 */
type EntryRead = {
  entry: { id: string; spaceId: string; state: "active" | "revoked" | "gone"; title: string | null; kind: string | null; proposalId: string | null; revoked: { at: string; reason: string | null } | null };
  state: "active" | "revoked" | "gone"; text: string | null; lineStart?: number; lineEnd?: number; lines?: number; updatedAt?: string;
};
const entry = ref<EntryRead | null>(null);
/** A share entry's id (sources/shared/entries.ts, `newId("se")`); a material's own ids start "s0". */
const ENTRY_ID = /^se[0-9a-z]{9}[0-9a-f]{10}$/;
const readEntry = (id: string, from: number, to: number) => get<EntryRead>(`/api/source-entries/${encodeURIComponent(id)}/text?from=${from}&to=${to}`);
/** The file's bytes (an image shown, other binaries downloaded). */
const fileRaw = computed(() => {
  const t = top.value;
  if (t?.kind !== "file" || !file.value) return "";
  return authUrl(`/api/runs/${t.runId}/file/raw?path=${encodeURIComponent(file.value.path)}&space=${encodeURIComponent(file.value.space)}`);
});
const fileSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const panel = ref<HTMLElement>();
// A document (a Feishu doc, Markdown) reads laid out, the cited lines set off; code keeps line numbers.
const raw = ref(false);
const asDocument = computed(() => !!source.value && !raw.value && readsAsDocument(source.value.source));
// A chat reads as a chat (senders, replies, images), as on its original's page.
const asChat = computed(() => !!source.value && !raw.value && source.value.source.kind === "chat");
/**
 * A citation opened from a material (`holder`): where its passage is now (docs/v2/context/cite-anchors.md §5).
 * `purged`: the original is gone from the index altogether, only what was cited is left.
 */
const cite = ref<CiteView | null>(null);
const purged = ref(false);
/** A record whose original changed: the passage as cited (default) or the original now. */
const citeShown = ref<"cited" | "now">("cited");
const notice = computed(() => (cite.value ? citeNotice(cite.value) : null));
/** The lines set off: where the cited passage is now (moved), else the lines the citation names. */
const hl = computed(() => {
  const t = top.value as { from?: number; to?: number } | undefined;
  return citeSpan(cite.value, t?.from, t?.to);
});
/** Show the passage as it was cited instead of the original now. */
const showCited = computed(() => !!cite.value && (purged.value || cite.value.state === "gone" || (cite.value.state === "changed" && cite.value.class === "record" && citeShown.value === "cited")));
const docParts = computed(() => {
  const s = source.value;
  if (!s) return null;
  return citedDocumentParts(String(s.text), s.lineStart, hl.value.from, hl.value.to);
});
// Documents (wide tables, screenshots) get a wider drawer; the owner can switch, and it is remembered.
const WIDE_KEY = "omem.drawerWide";
const wideChoice = ref<boolean | null>((() => { try { const v = localStorage.getItem(WIDE_KEY); return v === null ? null : v === "1"; } catch { return null; } })());
const wide = computed(() => wideChoice.value ?? (asDocument.value || asChat.value));
function toggleWide() {
  wideChoice.value = !wide.value;
  try { localStorage.setItem(WIDE_KEY, wideChoice.value ? "1" : "0"); } catch { /* private mode */ }
}
const citedEl = ref<HTMLElement>();
watch(citedEl, (el) => el?.scrollIntoView({ block: "center" }));
let opener: Element | null = null;

// 返回上一层时会再次读同一个对象，连第一次读取和展开中的请求也要作废。
let request = 0;
function beginRead() {
  const seq = ++request, target = top.value;
  return () => seq === request && target === top.value;
}
async function load(start?: number) {
  const t = top.value, current = beginRead();
  error.value = "";
  online.value = record.value = null;
  source.value = memory.value = message.value = page.value = file.value = cite.value = entry.value = null;
  expanding.value = raw.value = purged.value = false;
  citeShown.value = "cited";
  loading.value = !!t;
  if (!t) return;
  async function readInto<T>(target: Ref<T>, path: string) {
    const result = await get<T>(path);
    if (current()) target.value = result;
  }
  try {
    if (t.kind === "record") {
      const result = await resolveReference(t.href);
      if (result.type !== "profile" && result.type !== "line") throw new Error(unavailable);
      if (current()) record.value = result;
      return;
    }
    if (t.kind === "source" && t.id && LIVE_ID.test(t.id)) {
      const from = start ?? Math.max(1, (t.from ?? 1) - 25);
      return await readInto(online, `/api/peer-citations/${t.id}?from=${from}&to=${from + 99}`);
    }
    if (t.kind === "source" && t.id && ENTRY_ID.test(t.id)) {
      const r = await readEntry(t.id, t.from ? Math.max(1, t.from - 30) : 1, t.to ? t.to + 30 : 200).catch((e: { status?: number }) => (e.status === 404 ? null : Promise.reject(e)));
      if (!current()) return;
      // Not an entry after all: read it as a material.
      if (r) return void (entry.value = r);
    }
    if (t.kind === "source") {
      const id = t.id ?? (await get<{ id: string }>(`/api/sources/resolve?uri=${encodeURIComponent(t.uri!)}${t.space ? `&space=${t.space}` : ""}`)).id;
      if (!current()) return;
      // From a material: ask where the cited passage is now first (exact lines pick the citation), then read around it.
      if (t.holder && t.from) {
        const r = await get<{ gone?: boolean; cite?: CiteView }>(`/api/sources/${encodeURIComponent(id)}?from=${t.from}&to=${t.to ?? t.from}&holder=${encodeURIComponent(t.holder)}`);
        if (!current()) return;
        cite.value = r.cite ?? null;
        if (r.gone) {
          purged.value = true;
          return;
        }
      }
      const at = citeSpan(cite.value, t.from, t.to);
      const from = at.from ? Math.max(1, at.from - 30) : 1;
      const to = at.to ? at.to + 30 : 200;
      const read = await get(`/api/sources/${encodeURIComponent(id)}?from=${from}&to=${to}`);
      if (!current()) return;
      source.value = { ...read, id };
    } else if (t.kind === "memory") await readInto(memory, `/api/memories/${t.id}`);
    else if (t.kind === "message") await readInto(message, `/api/messages/${t.id}`);
    else if (t.kind === "page") await readInto(page, `/api/wiki/${t.space}/page/${t.slug}`);
    else if (t.kind === "file") await readInto(file, `/api/runs/${t.runId}/file?path=${encodeURIComponent(t.path)}${t.space ? `&space=${encodeURIComponent(t.space)}` : ""}`);
  } catch (e) {
    if (current()) error.value = t.kind === "record" ? unavailable : (e as Error).message;
  } finally {
    if (current()) loading.value = false;
  }
}
watch([top, accessKey], () => load(), { immediate: true });
watch(
  () => state.trail.length > 0,
  (open) => {
    if (open) {
      opener = document.activeElement;
      setTimeout(() => panel.value?.focus(), 0);
    } else if (opener instanceof HTMLElement) opener.focus();
  },
);

function back() {
  state.trail.pop();
}
function close() {
  state.trail = [];
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape" && state.trail.length && !state.palette) {
    e.preventDefault();
    back();
  }
}
onMounted(() => window.addEventListener("keydown", onKey));
onBeforeUnmount(() => {
  ++request;
  window.removeEventListener("keydown", onKey);
});

async function more(dir: "up" | "down") {
  const shared = entry.value, shown = shared ?? source.value;
  if (expanding.value || shown?.lineStart === undefined || shown.lineEnd === undefined) return;
  const from = dir === "up" ? Math.max(1, shown.lineStart - 120) : shown.lineStart;
  const to = dir === "down" ? shown.lineEnd + 120 : shown.lineEnd;
  const current = beginRead();
  expanding.value = true;
  try {
    if (shared) {
      const next = await readEntry(shared.entry.id, from, to);
      if (current()) entry.value = next;
    } else {
      const next = await get(`/api/sources/${encodeURIComponent(shown.id)}?from=${from}&to=${to}`);
      if (current()) source.value = { ...next, id: shown.id };
    }
  } catch (e) {
    if (current()) toast(`展开失败：${(e as Error).message}`, "error");
  } finally {
    if (current()) expanding.value = false;
  }
}
function openFull() {
  const t = top.value as Extract<CitationTarget, { kind: "source" }>;
  const at = citeSpan(cite.value, t.from, t.to);
  router.push({ path: `/sources/${source.value.id}`, query: at.from ? { from: String(at.from), to: String(at.to ?? at.from) } : {} });
  close();
}
function parseRef(ref: string): CitationTarget | null {
  let m = /^src:([^#\s]+)(?:#L(\d+)(?:-L?(\d+))?)?/.exec(ref);
  if (m) return { kind: "source", id: m[1], from: m[2] ? +m[2] : undefined, to: m[3] ? +m[3] : m[2] ? +m[2] : undefined };
  if ((m = /^mem:(\S+)/.exec(ref))) return { kind: "memory", id: m[1] };
  if ((m = /^msg:(\S+)/.exec(ref))) return { kind: "message", id: m[1] };
  return null;
}
const withHolder = (t: CitationTarget, holder: string): CitationTarget => (t.kind === "source" ? { ...t, holder } : t);
const title = computed(() => {
  const t = top.value;
  if (!t) return "";
  if (online.value) return online.value.title;
  if (t.kind === "source" && t.id && LIVE_ID.test(t.id)) return "在线引用";
  if (t.kind === "source") return entry.value ? entry.value.entry.title ?? "分享的材料" : source.value?.source?.uri ?? t.uri ?? t.label ?? "材料";
  if (t.kind === "memory") return "记忆";
  if (t.kind === "message") return "对话消息";
  if (t.kind === "file") return t.path;
  if (t.kind === "record") return record.value?.type === "profile" ? record.value.title : record.value ? "工作线" : "引用";
  return page.value?.meta.title ?? t.slug;
});
</script>

<template>
  <Transition name="drawer">
    <aside v-if="top" ref="panel" class="drawer" :class="{ wide }" tabindex="-1" role="dialog" aria-modal="false" :aria-label="title">
      <header>
        <button v-if="state.trail.length > 1" class="btn ghost sm icon" title="返回上一层（Esc）" @click="back"><Icon name="left" /></button>
        <div class="t ellipsis" :title="title">{{ title }}</div>
        <span v-if="state.trail.length > 1" class="muted small">{{ state.trail.length }} 层</span>
        <CopyReference v-if="record && top.kind === 'record'" compact :href="top.href" />
        <CopyReference v-if="page" compact label="复制页链" :href="pageHref(page.spaceId, page.slug, section)" />
        <button class="btn ghost sm wide-btn" :title="wide ? '收窄抽屉' : '加宽抽屉，宽表格和截图更好看'" @click="toggleWide">{{ wide ? "收窄" : "加宽" }}</button>
        <button class="btn ghost sm icon" title="关闭" @click="close"><Icon name="x" /></button>
      </header>
      <!-- Text here can be quoted into a run page's question or next fix (Runs.vue). -->
      <div class="body" data-quotable data-lines :data-ask-label="title">
        <!-- Before the chain below (its own v-if). The citation's passage when the original changed or is gone: what was cited (docs/v2/context/cite-anchors.md §5). -->
        <template v-if="!loading && !error && cite && notice">
          <div class="cite-note" :class="notice.tone" role="status">
            <Icon :name="notice.tone === 'info' ? 'info' : 'alert'" :size="15" />
            <span class="cite-text">{{ notice.text }}</span>
            <UiSegmented v-if="cite.state === 'changed' && cite.class === 'record' && !purged" v-model="citeShown" size="sm" aria-label="看哪一版" :options="[{ value: 'cited', label: '引用时' }, { value: 'now', label: '现在' }]" />
          </div>
          <template v-if="showCited">
            <div class="muted small cite-meta">
              引用时的内容（{{ cite.lines[0] === cite.lines[1] ? `L${cite.lines[0]}` : `L${cite.lines[0]}–${cite.lines[1]}` }}）<template v-if="citeCommit(cite.version)"> · 来自提交 <code>{{ citeCommit(cite.version) }}</code></template><template v-if="cite.truncated"> · 已截断，只存了开头 8 KB</template>
            </div>
            <CodeView v-if="cite.snapshot !== null" :text="cite.snapshot" :start="cite.lines[0]" :path="source?.source?.uri ?? (top as any).uri ?? ''" wrap />
            <p v-else class="muted small">引用时的内容没有存下来，也取不回了。段落开头是：“{{ cite.quote }}”</p>
          </template>
          <div v-else-if="cite.state === 'changed' && cite.class !== 'record' && cite.quote" class="cite-quote small">
            <span class="muted">引用时的段落开头：</span>{{ cite.quote }}
          </div>
        </template>

        <Skeleton v-if="loading" variant="lines" :rows="8" />
        <div v-else-if="error" class="err">
          <Icon name="alert" /> {{ error }}
          <button v-if="top.kind === 'source' && top.id && LIVE_ID.test(top.id)" class="btn sm ghost" @click="load()">重新读取</button>
        </div>
        <template v-else-if="online">
          <div class="meta row wrap">
            <span class="badge accent">在线引用</span>
            <span class="badge">{{ online.peer }}</span>
            <span class="muted small">更新于 {{ fmtTime(online.updatedAt) }} · 共 {{ online.lines }} 行</span>
            <button class="btn ghost sm" @click="load(online.lineStart)">重新读取</button>
          </div>
          <p class="muted small entry-note">这里显示共享方当前的原文。每次打开都会重新核对阅读权限。</p>
          <p v-if="hl.from && hl.from > online.lines" class="err">原文已变化，引用的行已超出范围。</p>
          <button v-if="online.lineStart > 1" class="btn ghost sm more" @click="load(Math.max(1, online.lineStart - 100))">上一段</button>
          <CodeView :text="online.text" :start="online.lineStart" :path="online.title" :from="hl.from" :to="hl.to" wrap />
          <button v-if="online.lineEnd < online.lines" class="btn ghost sm more" @click="load(online.lineEnd + 1)">下一段</button>
        </template>
        <template v-else-if="source && !showCited">
          <div class="meta row wrap">
            <span class="badge">{{ source.source.kind }}</span>
            <span class="badge">{{ source.source.spaceId }}</span>
            <span class="muted small">更新于 {{ fmtTime(source.source.updatedAt) }} · 共 {{ source.source.lines }} 行</span>
            <span class="spacer" />
            <CopyReference v-if="!source.source.deletedAt" :href="source.href" :span="cite?.state === 'changed' ? null : hl" :lines="source.source.lines" />
            <button v-if="readsAsDocument(source.source) || source.source.kind === 'chat'" class="btn ghost sm" @click="raw = !raw">{{ raw ? (source.source.kind === "chat" ? "聊天视图" : "排版视图") : "原文行号" }}</button>
          </div>
          <div v-if="source.source.deletedAt && !cite" class="err">这份材料已在 {{ fmtTime(source.source.deletedAt) }} 移除，引用的内容不再可用。</div>
          <template v-else>
            <button v-if="source.lineStart > 1" class="btn ghost sm more" :disabled="expanding" @click="more('up')">向上展开</button>
            <ChatView v-if="asChat" :source-id="source.id" :text="source.text" :start="source.lineStart" :space="source.source.spaceId" :from="hl.from" :to="hl.to" />
            <div v-else-if="asDocument && docParts" class="doc">
              <Markdown v-if="docParts.before.trim()" :source="docParts.before" :space="source.source.spaceId" />
              <div v-if="docParts.cited.trim()" ref="citedEl" class="cited-lines"><Markdown :source="docParts.cited" :space="source.source.spaceId" /></div>
              <Markdown v-if="docParts.after.trim()" :source="docParts.after" :space="source.source.spaceId" />
            </div>
            <CodeView v-else :text="source.text" :start="source.lineStart" :path="source.source.uri" :from="hl.from" :to="hl.to" wrap />
            <button v-if="source.lineEnd < source.source.lines" class="btn ghost sm more" :disabled="expanding" @click="more('down')">向下展开</button>
            <div class="row actions">
              <button class="btn sm" @click="openFull"><Icon name="external" :size="15" />打开完整材料</button>
            </div>
            <div v-if="source.citedBy?.length" class="cited">
              <div class="section-title">引用这份材料的页面</div>
              <a v-for="p in source.citedBy" :key="p.page_id" href="#" class="li" @click.prevent="openCitation({ kind: 'page', space: p.page_id.split('/')[0], slug: p.page_id.split('/').slice(1).join('/') })">{{ p.title }}</a>
            </div>
          </template>
        </template>

        <template v-else-if="source && showCited">
          <div class="row actions"><button class="btn sm" @click="openFull"><Icon name="external" :size="15" />打开完整材料</button></div>
        </template>

        <template v-else-if="entry">
          <div class="meta row wrap">
            <span class="badge accent">分享到这里的材料</span>
            <span class="badge">{{ entry.entry.spaceId }}</span>
            <span v-if="entry.state === 'active' && entry.updatedAt" class="muted small">更新于 {{ fmtTime(entry.updatedAt) }} · 共 {{ entry.lines }} 行</span>
          </div>
          <p class="muted small entry-note">读到的是原件现在的内容；原件放在哪、它的其他信息不对这里公开。</p>
          <div v-if="entry.state === 'revoked'" class="err">分享条目已撤销，引用的内容不再可用。<template v-if="entry.entry.revoked?.reason">原因：{{ entry.entry.revoked.reason }}</template></div>
          <div v-else-if="entry.state === 'gone'" class="err">原材料已删除，引用的内容不再可用。</div>
          <template v-else-if="entry.text !== null">
            <button v-if="(entry.lineStart ?? 1) > 1" class="btn ghost sm more" :disabled="expanding" @click="more('up')">向上展开</button>
            <CodeView :text="entry.text" :start="entry.lineStart ?? 1" :path="entry.entry.title ?? ''" :from="hl.from" :to="hl.to" wrap />
            <button v-if="(entry.lineEnd ?? 0) < (entry.lines ?? 0)" class="btn ghost sm more" :disabled="expanding" @click="more('down')">向下展开</button>
          </template>
          <div v-if="entry.entry.proposalId" class="row actions">
            <router-link :to="{ path: '/evolution', query: proposalQuery({ kind: 'source.share', id: entry.entry.proposalId }) }" class="btn sm" @click="close">看分享它的提议</router-link>
          </div>
        </template>

        <template v-else-if="file">
          <div class="meta row wrap">
            <span class="badge">{{ file.space }}</span>
            <span class="muted small">{{ { worktree: "评审 / 交办的工作区", branch: "分支上的版本", repo: "仓库当前检出", source: "已索引的材料" }[file.from] ?? file.from }} · {{ file.lines ? `共 ${file.lines.length} 行` : fileSize(file.size) }}</span>
            <a v-if="file.binary" class="btn ghost sm" :href="fileRaw" :download="file.path.split('/').pop()"><Icon name="download" :size="13" />下载</a>
          </div>
          <img v-if="file.binary === 'image'" class="file-image" :src="fileRaw" :alt="file.path" />
          <p v-else-if="file.binary" class="muted small">{{ file.binary === "large" ? "文件超过 2 MB，不在这里显示；可以下载查看。" : "这是二进制文件，不支持预览；可以下载查看。" }}</p>
          <CodeView v-else-if="file.lines" :text="file.lines.join('\n')" :start="1" :path="file.path" :from="(top as any).from" :to="(top as any).to ?? (top as any).from" />
        </template>

        <template v-else-if="memory">
          <div class="memcard" :class="memory.memory.status">
            <div class="row small">
              <span class="badge accent">{{ memoryKindLabel[memory.memory.kind] ?? memory.memory.kind }}</span>
              <span v-if="memory.memory.status !== 'active'" class="badge warn">{{ statusLabel[memory.memory.status] }}</span>
              <span class="muted">{{ memory.memory.subject }}</span>
            </div>
            <p><MemoryText :text="memory.memory.content" :space="memory.memory.spaceId" :holder="`mem:${memory.memory.id}`" /></p>
            <div class="muted small">有效期：{{ fmtTime(memory.memory.validFrom, false) || "?" }} → {{ memory.memory.validTo ? fmtTime(memory.memory.validTo, false) : "至今" }} · {{ memory.memory.createdBy === "user" ? "本人" : "助理" }}记录</div>
          </div>
          <div v-if="memory.memory.sourceRefs.length" class="refs">
            <div class="section-title">来源</div>
            <template v-for="r in memory.memory.sourceRefs" :key="r">
              <a v-if="parseRef(r)" href="#" class="ref small" :title="r" @click.prevent="openCitation(withHolder(parseRef(r)!, `mem:${memory.memory.id}`))">{{ refWords(r) }}</a>
              <span v-else class="mono small muted">{{ r }}</span>
            </template>
          </div>
          <div v-if="memory.history.length > 1" class="chain">
            <div class="section-title">演变</div>
            <ol>
              <li v-for="h in memory.history" :key="h.id" :class="{ cur: h.id === memory.memory.id }">
                <div class="small muted">{{ fmtTime(h.validFrom) }} · {{ statusLabel[h.status] }}</div>
                <div><MemoryText :text="h.content" :space="h.spaceId" /></div>
              </li>
            </ol>
          </div>
        </template>

        <template v-else-if="message">
          <div class="muted small">{{ message.role === "user" ? "本人" : "助理" }} · {{ fmtTime(message.createdAt) }}</div>
          <Markdown :source="message.text" />
          <router-link :to="`/ask/${message.conversationId}`" class="btn sm" @click="close">打开对话</router-link>
        </template>

        <template v-else-if="record?.type === 'profile'">
          <ProfileFactRow v-for="fact in record.facts" :key="fact.id" :fact="fact" :label="profileAspect[fact.aspect]" />
        </template>
        <template v-else-if="record?.type === 'line'">
          <router-link :to="lineRoute(record.space, record.id)" class="btn sm" target="_blank" rel="noopener">在新标签页打开工作线</router-link>
        </template>
        <template v-else-if="page">
          <p v-if="page.meta.summary" class="muted">{{ page.meta.summary }}</p>
          <Markdown :source="page.body" :space="page.spaceId" :wiki-slug="page.slug" :fragment="section" :holder="`page:${page.spaceId}/${page.slug}`" />
          <router-link :to="pageRoute(page.spaceId, page.slug, section)" class="btn sm" @click="close">在 Wiki 中打开</router-link>
        </template>
      </div>
    </aside>
  </Transition>
</template>

<style scoped>
.drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(560px, 100vw);
  transition: width 0.15s ease;
  background: var(--panel);
  border-left: 1px solid var(--line);
  box-shadow: var(--shadow-lg);
  z-index: 40;
  display: flex;
  flex-direction: column;
  outline: none;
}
.drawer.wide {
  width: min(1040px, 94vw);
}
@media (max-width: 760px) {
  .drawer.wide {
    width: 100vw;
  }
  .wide-btn {
    display: none;
  }
}
header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px 10px 16px;
  border-bottom: 1px solid var(--line);
  min-height: 52px;
}
.t {
  flex: 1;
  font-weight: 600;
  font-family: var(--mono);
  font-size: 13px;
}
.body {
  grid-template-columns: minmax(0, 1fr);
  padding: 16px;
  overflow: auto;
  display: grid;
  gap: 12px;
  align-content: start;
}
.cite-note {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 13px;
  background: var(--sunken);
  color: var(--text);
}
.cite-note.warn { background: var(--warn-soft, var(--sunken)); color: var(--warn, var(--text)); }
.cite-note.danger { background: var(--danger-soft); color: var(--danger); }
.cite-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.cite-meta { overflow-wrap: anywhere; }
.cite-quote { padding: 8px 12px; border-left: 3px solid var(--line); background: var(--sunken); border-radius: 0 6px 6px 0; overflow-wrap: anywhere; }
.file-image { display: block; max-width: 100%; height: auto; margin: 8px 0; border: 1px solid var(--line); border-radius: 6px; background: repeating-conic-gradient(var(--sunken) 0 25%, transparent 0 50%) 0 0 / 16px 16px; }
.meta {
  gap: 6px;
}
.more {
  justify-self: center;
}
.doc {
  min-width: 0;
  overflow-wrap: break-word;
}
/* Feishu tables keep their columns and scroll sideways instead of squeezing every cell. */
.doc :deep(table) {
  display: block;
  max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
}
.doc :deep(th),
.doc :deep(td) {
  min-width: 140px;
  vertical-align: top;
  overflow-wrap: normal;
  word-break: normal;
}
.doc :deep(img) {
  max-width: 100%;
  height: auto;
}
.actions {
  margin-top: 4px;
}
.entry-note {
  margin: 0;
  overflow-wrap: anywhere;
}
.err {
  display: flex;
  gap: 8px;
  align-items: center;
  color: var(--danger);
  background: var(--danger-soft);
  padding: 10px 12px;
  border-radius: 8px;
}
.cited {
  display: grid;
  gap: 2px;
  margin-top: 8px;
}
.cited .li {
  padding: 4px 0;
}
.memcard {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 14px;
}
.memcard p {
  font-size: 15px;
  margin: 8px 0;
}
.memcard.superseded p,
.memcard.retracted p {
  text-decoration: line-through;
  color: var(--muted);
}
.refs {
  display: grid;
  gap: 4px;
}
.chain ol {
  margin: 0;
  padding-left: 20px;
  display: grid;
  gap: 10px;
}
.chain li.cur {
  font-weight: 600;
}
.drawer-enter-active,
.drawer-leave-active {
  transition: transform 0.18s ease, opacity 0.18s;
}
.drawer-enter-from,
.drawer-leave-to {
  transform: translateX(24px);
  opacity: 0;
}
</style>
