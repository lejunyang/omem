<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import FindingList from "../../profiles/components/FindingList.vue";
import ProfileFactRow from "../../profiles/components/ProfileFactRow.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import Icon from "../../../ui/Icon.vue";
import { loadProfile } from "../../profiles/lib/findings-api";
import type { ProfileFact } from "../../profiles/lib/findings";
import { capAnywhere } from "../../../lib/caps";

/**
 * Above a captured chat (views/Sources.vue): what 整理 knows about it (docs/v2/context/source-findings.md) —
 * its profile (what it is for, what kind of group, the topics lately and who drives each; topics nobody
 * cited for a while fold under “较早的话题”) and its latest 整理结果. Only what this reader may see.
 * The whole block folds away (remembered in this browser) so the chat is one click from the top.
 */
const props = defineProps<{ chatId: string; group?: boolean }>();

const facts = ref<ProfileFact[]>([]);
const loading = ref(true);
const failed = ref("");
const findingCount = ref<number | null>(null);
let seq = 0;
async function load() {
  const n = ++seq;
  loading.value = true;
  failed.value = "";
  facts.value = [];
  findingCount.value = null;
  try {
    const p = await loadProfile(`chat:${props.chatId}`);
    if (n === seq) facts.value = p.facts;
  } catch (e) {
    if (n === seq) failed.value = (e as Error).message;
  } finally {
    if (n === seq) loading.value = false;
  }
}
watch(() => props.chatId, load, { immediate: true });
onBeforeUnmount(() => void ++seq);

const KEY = "omem.chatDigest";
const open = ref((() => { try { return localStorage.getItem(KEY) !== "0"; } catch { return true; } })());
function toggle() {
  open.value = !open.value;
  try { localStorage.setItem(KEY, open.value ? "1" : "0"); } catch { /* private mode */ }
}

const of = (aspect: string) => facts.value.filter((f) => f.aspect === aspect);
const purpose = computed(() => of("purpose"));
const kinds = computed(() => of("kind"));
type Topic = { name: string; about: ProfileFact[]; drivers: ProfileFact[]; stale: boolean; at: string };
/** The topics with what is said about each and who drives it; stale when every “在谈” fact of it is. */
const topics = computed(() => {
  const by = new Map<string, Topic>();
  const at = (name: string) => by.get(name) ?? by.set(name, { name, about: [], drivers: [], stale: false, at: "" }).get(name)!;
  for (const f of facts.value) {
    if (!f.topic || (f.aspect !== "topic" && f.aspect !== "driver")) continue;
    const t = at(f.topic);
    (f.aspect === "topic" ? t.about : t.drivers).push(f);
    if (f.updatedAt > t.at) t.at = f.updatedAt;
  }
  const list = [...by.values()];
  for (const t of list) t.stale = t.about.length > 0 && t.about.every((f) => f.stale);
  return list.sort((a, b) => b.at.localeCompare(a.at));
});
const fresh = computed(() => topics.value.filter((t) => !t.stale));
const older = computed(() => topics.value.filter((t) => t.stale));
const showOlder = ref(false);
const hasProfile = computed(() => facts.value.length > 0);

const canMark = computed(() => capAnywhere("memory.write"));
function gone(id: string) {
  facts.value = facts.value.filter((f) => f.id !== id);
}
const where = computed(() => (props.group === false ? "这个会话" : "这个群"));
/** The folded line: how much there is. */
const summary = computed(() => [
  fresh.value.length ? `${fresh.value.length} 个在谈的话题` : "",
  findingCount.value ? `最近 ${findingCount.value} 条整理结果` : "",
].filter(Boolean).join(" · "));
</script>

<template>
  <section class="chat-digest" :aria-label="`${where}的画像和整理结果`">
    <header class="cd-head">
      <strong>{{ group === false ? "会话画像" : "群画像" }}与整理结果</strong>
      <span v-if="!open && summary" class="muted small sumline">{{ summary }}</span>
      <span class="spacer" />
      <button type="button" class="btn ghost sm" :aria-expanded="open" @click="toggle"><Icon :name="open ? 'down' : 'right'" :size="14" />{{ open ? "收起" : "展开" }}</button>
    </header>
    <div v-show="open" class="cd-body">
      <div class="part">
        <Skeleton v-if="loading" variant="lines" :rows="3" />
        <p v-else-if="failed" class="muted small">画像没取到：{{ failed }}</p>
        <p v-else-if="!hasProfile" class="muted small">整理还没写过{{ where }}的画像。新消息整理过几批后，这里会写它是做什么的、最近在谈什么、谁在推。</p>
        <template v-else>
          <dl v-if="purpose.length || kinds.length" class="basics">
            <template v-if="purpose.length"><dt>用途</dt><dd><ProfileFactRow v-for="f in purpose" :key="f.id" :fact="f" :can-mark="canMark && f.canRetract !== false" @gone="gone" /></dd></template>
            <template v-if="kinds.length"><dt>类型</dt><dd><ProfileFactRow v-for="f in kinds" :key="f.id" :fact="f" :can-mark="canMark && f.canRetract !== false" @gone="gone" /></dd></template>
          </dl>
          <div v-if="fresh.length" class="topics">
            <div class="section-title">最近在谈</div>
            <div v-for="t in fresh" :key="t.name" class="topic">
              <div class="tn">{{ t.name }}</div>
              <ProfileFactRow v-for="f in t.about" :key="f.id" :fact="f" :can-mark="canMark && f.canRetract !== false" @gone="gone" />
              <ProfileFactRow v-for="f in t.drivers" :key="f.id" :fact="f" label="谁在推" :can-mark="canMark && f.canRetract !== false" @gone="gone" />
            </div>
          </div>
          <p v-else-if="!older.length" class="muted small">还没有记下最近在谈的话题。</p>
          <div v-if="older.length" class="older">
            <button type="button" class="lnk small" :aria-expanded="showOlder" @click="showOlder = !showOlder">{{ showOlder ? "收起较早的话题" : `较早的话题 ${older.length} 个` }}</button>
            <div v-if="showOlder" class="topics stale">
              <div v-for="t in older" :key="t.name" class="topic">
                <div class="tn">{{ t.name }}</div>
                <ProfileFactRow v-for="f in t.about" :key="f.id" :fact="f" :can-mark="canMark && f.canRetract !== false" @gone="gone" />
                <ProfileFactRow v-for="f in t.drivers" :key="f.id" :fact="f" label="谁在推" :can-mark="canMark && f.canRetract !== false" @gone="gone" />
              </div>
            </div>
          </div>
        </template>
      </div>
      <div class="part">
        <div class="section-title">整理结果</div>
        <FindingList :chat="chatId" :limit="5" :empty="`整理还没有从${where}记下结果。`" @count="(n) => (findingCount = n)" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.chat-digest { max-width: 860px; margin-bottom: 16px; padding: 12px 16px 14px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); display: grid; gap: 10px; min-width: 0; }
.cd-head { display: flex; align-items: center; gap: 10px; min-width: 0; flex-wrap: wrap; }
.cd-head strong { font-size: 14px; }
.sumline { min-width: 0; }
.spacer { flex: 1; }
.cd-body { display: grid; gap: 14px; min-width: 0; }
.part { display: grid; gap: 8px; min-width: 0; }
.part + .part { border-top: 1px solid var(--line); padding-top: 12px; }
.part > p { margin: 0; }
.section-title { margin: 0; }
.basics { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 12px; margin: 0; }
.basics dt { color: var(--muted); font-size: 12.5px; line-height: 22px; }
.basics dd { margin: 0; display: grid; gap: 2px; min-width: 0; }
.topics { display: grid; gap: 10px; min-width: 0; }
.topic { display: grid; gap: 2px; padding-left: 10px; border-left: 2px solid var(--accent-soft); min-width: 0; }
.tn { font-weight: 600; font-size: 13.5px; overflow-wrap: anywhere; }
.stale .topic { border-left-color: var(--line); }
.stale .tn { color: var(--ink-2); font-weight: 500; }
.older { display: grid; gap: 8px; }
.older > .lnk { justify-self: start; }
</style>
