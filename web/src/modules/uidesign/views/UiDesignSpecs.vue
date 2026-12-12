<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { get, onServerEvent } from "../../../api";
import Icon from "../../../components/Icon.vue";
import Skeleton from "../../../components/Skeleton.vue";
import UiDesignFrame from "../components/UiDesignFrame.vue";
import UiDesignSpec from "../components/UiDesignSpec.vue";
import { pageParam } from "../../../lib/route";
import { scopedSpecsForSpace, specForSpace, specUseText, udPath, type SpecEntry } from "../lib/uidesign";
import { currentSpace, state } from "../../../store";

/**
 * 设计 → 规范 (docs/v2/ui-design.md §4): the design specs the person may read, the one the current space
 * uses marked and opened first; the opened one beside the list (`/uidesign/specs/<名>`, UiDesignSpec).
 */
const name = pageParam("/uidesign/specs/:id?");
const router = useRouter();
const specs = ref<SpecEntry[] | null>(null);
const failed = ref("");
let seq = 0;
async function load() {
  const my = ++seq;
  try {
    const r = await get<{ specs: SpecEntry[] }>("/api/uidesign/specs");
    if (my === seq) (specs.value = r.specs), (failed.value = "");
  } catch (e) {
    if (my === seq) (failed.value = (e as Error).message), (specs.value = []);
  }
}
void load();
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  const ev = e as { type: string; entity?: string };
  if (ev.type === "changed" && (ev.entity === "uidesign-spec" || ev.entity === "space")) {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 500);
  }
});
onBeforeUnmount(() => { ++seq; off(); clearTimeout(timer); });

/** The spec the current space uses (its own setting, else its business space's). */
const used = computed(() => specForSpace(state.spaces, state.space));
/** The specs the current space uses for some folders or pages (uidesign.specs). */
const scoped = computed(() => scopedSpecsForSpace(state.spaces, state.space));
const usedMissing = computed(() => !!used.value && !!specs.value && !specs.value.some((s) => s.name === used.value));
// No spec opened: the current space's, when there is one.
watch([specs, used], () => {
  if (!name.value && used.value && specs.value?.some((s) => s.name === used.value)) void router.replace(udPath("specs", used.value));
}, { immediate: true });
const rank = (n: string) => (n === used.value ? 2 : scoped.value.includes(n) ? 1 : 0);
const sorted = computed(() => [...(specs.value ?? [])].sort((a, b) => rank(b.name) - rank(a.name) || a.name.localeCompare(b.name)));
const here = computed(() => currentSpace());
const settingsLink = computed(() => `#/settings?tab=spaces&space=${encodeURIComponent(here.value?.kind === "repo" && here.value.parentId ? here.value.parentId : state.space)}`);
</script>

<template>
  <UiDesignFrame tab="specs">
    <template #head>
      <span class="small muted">{{ specs ? `${specs.length} 份规范` : "" }}{{ used ? ` · 当前空间用 ${used}` : specs ? " · 当前空间没有指定规范" : "" }}</span>
    </template>
    <template #list>
      <Skeleton v-if="!specs" :rows="4" />
      <p v-else-if="failed" class="small none err">{{ failed }}</p>
      <p v-else-if="!specs.length" class="muted small none">还没有能看的设计规范。</p>
      <router-link v-for="s in sorted" :key="s.name" :to="udPath('specs', s.name)" class="ud-row" :class="{ on: s.name === name }" :aria-current="s.name === name ? 'page' : undefined">
        <span class="t ellipsis" :title="s.name">{{ s.name }}</span>
        <span class="row wrap small meta">
          <span v-if="s.name === used" class="badge accent">当前空间在用</span>
          <span v-else-if="scoped.includes(s.name)" class="badge accent">当前空间按范围用</span>
          <span v-if="s.error" class="badge danger" :title="s.error.message">读不了</span>
          <span v-if="s.extends" class="muted">继承 {{ s.extends }}</span>
          <span v-if="s.components !== undefined" class="muted">组件 {{ s.components }} · 模式 {{ s.patterns }}</span>
          <span v-for="(u, k) in s.spaces" :key="`${u.id}-${k}`" class="muted use">用在 {{ specUseText(u) }}</span>
        </span>
      </router-link>
    </template>

    <UiDesignSpec v-if="name" :key="name" :name="name" />
    <div v-else class="empty ud-empty">
      <Icon name="compass" :size="34" />
      <h3>{{ usedMissing ? `规范 ${used} 不在知识库里` : "这个空间还没有设计规范" }}</h3>
      <p>设计规范写下这个团队的界面怎么做：颜色、间距、字号的档位，组件库组件和项目自己画的块，常见页面的做法，必须遵守的规则。检查、出原型和设计助理都照它来。</p>
      <ol class="ud-steps-howto">
        <li>在数据目录的 <code>library/_uidesign/&lt;规范名&gt;/</code> 下放四个文件：<code>tokens.json</code>、<code>components.yaml</code>、<code>rules.yaml</code>、<code>README.md</code>，页面模式放 <code>patterns/&lt;id&gt;.md</code>。照 omem 仓库里的示例规范写，只有 <code>tokens.json</code> 也算一份。</li>
        <li>想在团队的规范上改一点，在 <code>rules.yaml</code> 里写 <code>extends: &lt;上一级&gt;</code>，只写不同的地方。</li>
        <li>在空间设置的“界面设计”里选这份规范（配置键 <code>uidesign.spec</code>），仓库空间不设时跟所属业务空间。一个仓库里 PC 端和移动端各一份时，在“按目录或页面用别的规范”里加一行（<code>uidesign.specs</code>）。</li>
      </ol>
      <a class="btn sm" :href="settingsLink">打开空间设置</a>
    </div>
  </UiDesignFrame>
</template>

<style scoped>
/* One line per space that uses it; a scope's folders and pages wrap instead of being cut off. */
.use {
  max-width: 100%;
  min-width: 0;
  overflow-wrap: anywhere;
}
.err {
  color: var(--danger);
}
.ud-empty {
  max-width: 620px;
  margin: 0 auto;
}
.ud-empty p {
  max-width: none;
}
.ud-steps-howto {
  text-align: left;
  margin: 0 auto 18px;
  padding-left: 1.4em;
  display: grid;
  gap: 6px;
  color: var(--ink-2);
  font-size: 13.5px;
}
</style>
