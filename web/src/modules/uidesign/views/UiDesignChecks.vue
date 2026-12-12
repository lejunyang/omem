<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { get, onServerEvent } from "../../../api";
import Icon from "../../../components/Icon.vue";
import Skeleton from "../../../components/Skeleton.vue";
import UiDesignCheck from "../components/UiDesignCheck.vue";
import UiDesignFrame from "../components/UiDesignFrame.vue";
import UiSegmented from "../../../components/UiSegmented.vue";
import VirtualList from "../../../components/VirtualList.vue";
import { pageParam } from "../../../lib/route";
import { CHECK_KIND, checkTarget, OUTCOME, udPath, udSpaces, type CheckKind, type UiCheck } from "../lib/uidesign";
import { relTime, state } from "../../../store";

/**
 * 设计 → 检查 (docs/v2/ui-design.md §8): the interface checks of the current space (with its
 * repositories'), newest first — source checks when a coding task is handed in, page checks of a
 * prototype's scenes or a page, comparisons against a baseline — and one opened beside the list
 * (`/uidesign/checks/<id>`, UiDesignCheck) with its findings to work through.
 */
const id = pageParam("/uidesign/checks/:id?");
const checks = ref<UiCheck[] | null>(null);
const kind = ref<"" | CheckKind>("");
let seq = 0;
async function load() {
  const my = ++seq;
  const lists = await Promise.all(udSpaces(state.spaces, state.space).map((s) => get<{ checks: UiCheck[] }>(`/api/uidesign/checks?space=${encodeURIComponent(s)}&limit=200`).then((r) => r.checks).catch(() => [] as UiCheck[])));
  if (my !== seq) return;
  const seen = new Set<string>();
  checks.value = lists.flat().filter((c) => !seen.has(c.id) && seen.add(c.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
void load();
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  if ((e.type === "run" && e.status !== "running") || (e.type === "changed" && e.entity.startsWith("uidesign"))) {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 1200);
  }
});
onBeforeUnmount(() => { ++seq; off(); clearTimeout(timer); });

const shown = computed(() => (checks.value ?? []).filter((c) => !kind.value || c.kind === kind.value));
const kinds = [{ value: "" as const, label: "全部" }, { value: "source" as const, label: "源码" }, { value: "page" as const, label: "页面" }, { value: "compare" as const, label: "对照" }];
const spaceName = (sid: string) => state.spaces.find((s) => s.id === sid)?.name ?? sid;
const many = computed(() => new Set((checks.value ?? []).map((c) => c.spaceId)).size > 1);
</script>

<template>
  <UiDesignFrame tab="checks">
    <template #head>
      <UiSegmented v-model="kind" size="sm" :options="kinds" aria-label="检查的种类" />
    </template>
    <template #list>
      <Skeleton v-if="!checks" :rows="5" />
      <p v-else-if="!shown.length" class="muted small none">{{ checks.length ? "没有这一类的检查。" : "这个空间还没有界面检查。编码任务改了界面文件、原型交了新版本、或让助手查一个页面时，结果会出现在这里。空间要先有设计规范。" }}</p>
      <VirtualList v-else :items="shown" :item-key="(c) => c.id" :estimate="64">
        <template #default="{ item: c }">
          <router-link :to="udPath('checks', c.id)" class="ud-row" :class="{ on: c.id === id }" :aria-current="c.id === id ? 'page' : undefined">
            <span class="t ellipsis" :title="checkTarget(c).title">{{ checkTarget(c).text }}</span>
            <span class="row wrap small meta">
              <span class="badge">{{ CHECK_KIND[c.kind] }}</span>
              <span class="badge" :class="OUTCOME[c.outcome].tone">{{ OUTCOME[c.outcome].label }}</span>
              <span v-if="c.summary.error" class="err-n">错误 {{ c.summary.error }}</span>
              <span v-if="c.summary.warn" class="muted">提醒 {{ c.summary.warn }}</span>
            </span>
            <span class="small muted ellipsis">{{ [c.scene ? `场景 ${c.scene}` : "", c.spec ? `规范 ${c.spec}` : "", many ? spaceName(c.spaceId) : "", relTime(c.createdAt)].filter(Boolean).join(" · ") }}</span>
          </router-link>
        </template>
      </VirtualList>
    </template>

    <UiDesignCheck v-if="id" :id="id" :key="id" />
    <div v-else class="empty">
      <Icon name="target" :size="34" />
      <h3>检查</h3>
      <p>按设计规范查界面：源码里的颜色、间距、字号是不是 token，该用组件的地方有没有手写；页面上文字有没有被裁掉、对比度够不够；有确认的原型或设计稿时逐层对照。点左边一次检查，成批处理它的问题。</p>
    </div>
  </UiDesignFrame>
</template>

<style scoped>
.err-n {
  color: var(--danger);
}
</style>
