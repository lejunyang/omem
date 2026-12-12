<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { get, onServerEvent } from "../../../api";
import Icon from "../../../components/Icon.vue";
import Skeleton from "../../../components/Skeleton.vue";
import UiDesignFrame from "../components/UiDesignFrame.vue";
import UiDesignProto from "../components/UiDesignProto.vue";
import UiSegmented from "../../../components/UiSegmented.vue";
import VirtualList from "../../../components/VirtualList.vue";
import { pageParam } from "../../../lib/route";
import { CARRIER, PROTO_STATUS, stageCount, STAGES, udPath, udSpaces, type ProtoStatus, type UiProto } from "../lib/uidesign";
import { relTime, state } from "../../../store";

/**
 * 设计 → 原型 (docs/v2/ui-design.md §6): the prototypes of the current space (with its repositories'),
 * last changed first: where each is, its version and how far toward production; one opened beside the
 * list (`/uidesign/protos/<id>`, UiDesignProto).
 */
const id = pageParam("/uidesign/protos/:id?");
const protos = ref<UiProto[] | null>(null);
const filter = ref<"" | ProtoStatus | "live">("live");
let seq = 0;
async function load() {
  const my = ++seq;
  const lists = await Promise.all(udSpaces(state.spaces, state.space).map((s) => get<UiProto[]>(`/api/uidesign/protos?space=${encodeURIComponent(s)}&limit=200`).catch(() => [] as UiProto[])));
  if (my !== seq) return;
  const seen = new Set<string>();
  protos.value = lists.flat().filter((p) => !seen.has(p.id) && seen.add(p.id)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
void load();
let timer: ReturnType<typeof setTimeout> | undefined;
const off = onServerEvent((e) => {
  if (e.type === "run" || e.type === "ask" || (e.type === "changed" && e.entity.startsWith("uidesign"))) {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 1200);
  }
});
onBeforeUnmount(() => { ++seq; off(); clearTimeout(timer); });

const count = (s: ProtoStatus) => (protos.value ?? []).filter((p) => p.status === s).length;
const filters = computed(() => [
  { value: "live" as const, label: "在做" },
  { value: "review" as const, label: `等确认${count("review") ? ` ${count("review")}` : ""}` },
  { value: "confirmed" as const, label: "已确认" },
  { value: "" as const, label: "全部" },
]);
const shown = computed(() => (protos.value ?? []).filter((p) => (filter.value === "live" ? p.status !== "dropped" : !filter.value || p.status === filter.value)));
const who = (p: UiProto) => (p.createdBy === state.me?.id ? "你" : p.createdByName ?? p.createdBy);
const stageText = (p: UiProto) => (p.stage ? `${stageCount(p.stage)}/4 ${STAGES.find((s) => s.stage === p.stage)?.short}` : "");
</script>

<template>
  <UiDesignFrame tab="protos">
    <template #head>
      <UiSegmented v-model="filter" size="sm" :options="filters" aria-label="原型的状态" />
    </template>
    <template #list>
      <Skeleton v-if="!protos" :rows="5" />
      <p v-else-if="!shown.length" class="muted small none">{{ protos.length ? "没有这一类的原型。" : "这个空间还没有原型。在对话里让助手“在示例商城的退款页上做个原型”，它会在仓库分支上改出可点的页面，每一版都在这里。" }}</p>
      <VirtualList v-else :items="shown" :item-key="(p) => p.id" :estimate="70">
        <template #default="{ item: p }">
          <router-link :to="udPath('protos', p.id)" class="ud-row" :class="{ on: p.id === id }" :aria-current="p.id === id ? 'page' : undefined">
            <span class="t clamp2" :title="p.title">{{ p.title }}</span>
            <span class="row wrap small meta">
              <span class="badge" :class="PROTO_STATUS[p.status].tone">{{ PROTO_STATUS[p.status].label }}</span>
              <span class="muted">{{ CARRIER[p.carrier] }}{{ p.version ? ` · 第 ${p.version} 版` : "" }}</span>
              <span v-if="p.stage" class="badge ok" :title="`完成度：${STAGES.find((s) => s.stage === p.stage)?.label}`">{{ stageText(p) }}</span>
              <span v-if="p.busy" class="badge accent">在改</span>
            </span>
            <span class="row wrap small meta">
              <span class="muted">{{ who(p) }} · {{ relTime(p.updatedAt) }}</span>
              <span v-if="p.itemTitle" class="muted ellipsis it" :title="p.itemTitle">事项：{{ p.itemTitle }}</span>
            </span>
          </router-link>
        </template>
      </VirtualList>
    </template>

    <UiDesignProto v-if="id" :id="id" :key="id" />
    <div v-else class="empty">
      <Icon name="compass" :size="34" />
      <h3>原型</h3>
      <p>在业务仓库的真实页面上改出可点的原型，或做一个独立页面。每一版有场景截图、检查结果和批注；发起人或设计同学确认的那一版是开发和走查的基准，确认后能转成正式代码。</p>
      <p class="small">发起原型：在对话里告诉助手要做什么、在哪个仓库。成员要本人在“能做什么”里打开“发起原型”。</p>
    </div>
  </UiDesignFrame>
</template>

<style scoped>
.it {
  max-width: 100%;
}
</style>
