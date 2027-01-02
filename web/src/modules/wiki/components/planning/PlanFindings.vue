<script setup lang="ts">
import { computed } from "vue";
import { plainLine } from "../../../../lib/plain";
import { openCitation } from "../../../../store";
import RichText from "../../../../ui/RichText.vue";
import VirtualList from "../../../../ui/VirtualList.vue";
import { topicPage, type Domain, type Planning } from "../../lib/planning";

const props = defineProps<{ data: Planning; space: string; name: string; domains: boolean; disabled: boolean }>();
defineEmits<{ investigate: [domain: Domain] }>();
const statuses = { sampled: "已抽查", deferred: "待调查", excluded: "不收录" };
const relations = { child: "下级空间", parent: "上级空间", related: "相关空间" };
const where: Record<string, string> = { merge: "并入已有页", memory: "记成记忆", metric: "补充口径", source: "保留原材料", "new-section": "缺少合适栏目" };
const spaceName = (space?: string) => !space || space === props.space ? props.name : props.data.spaces.find(s => s.id === space)?.name ?? "其他空间";
const other = computed(() => [
  ...(props.data.plan?.reuse ?? []).map(r => ({ ...r, label: "复用已有页", link: topicPage(r.page, props.space, true) })),
  ...(props.data.plan?.skipped ?? []).map(r => ({ ...r, label: where[r.to] ?? "暂不单写", link: r.page && topicPage(r.page, props.space, false) })),
]);
</script>

<template>
  <div v-if="domains" class="findings">
    <p v-if="!data.plan?.domains.length" class="muted">本次规划还没有列出业务。</p>
    <VirtualList v-else :items="data.plan.domains" :item-key="(d,i) => d.name + i" :estimate="160">
      <template #default="{item:d}">
        <article>
          <div class="row wrap">
            <strong>{{ plainLine(d.name) }}</strong>
            <span class="small" :class="d.status === 'deferred' ? 'warn-text' : 'muted'">{{ statuses[d.status] }}</span>
            <span class="spacer" />
            <button type="button" class="btn sm" :disabled="disabled" @click="$emit('investigate',d)">继续调查</button>
          </div>
          <RichText v-if="d.scope" :space="space" :text="d.scope" />
          <p class="small muted">建议主文放在「{{ spaceName(d.owner) }}」<template v-if="d.aliases.length"> · 别名 {{ d.aliases.map(s => plainLine(s)).join("、") }}</template></p>
          <p v-if="d.branchTitles?.length" class="small muted">材料分支　{{ d.branchTitles.map(s => plainLine(s)).join("、") }}</p>
          <p v-if="d.next">下一步　<RichText :space="space" :text="d.next" /></p>
        </article>
      </template>
    </VirtualList>
    <details v-if="data.spaces.length">
      <summary>业务可能归属的其他空间（{{ data.spaces.length }}）</summary>
      <VirtualList :items="data.spaces" :item-key="s => s.id" :estimate="80">
        <template #default="{item:s}">
          <article><strong>{{ s.name }} · {{ relations[s.relation] }}</strong><RichText v-if="s.description" :text="s.description" :space="s.id" /></article>
        </template>
      </VirtualList>
    </details>
  </div>
  <p v-else-if="!other.length" class="muted">没有记录复用或暂不单写的主题。</p>
  <VirtualList v-else :items="other" :item-key="(r,i) => r.topic + i" :estimate="96">
    <template #default="{item:r}">
      <article>
        <div class="row wrap"><strong>{{ plainLine(r.topic) }}</strong><span class="small muted">{{ r.label }}</span></div>
        <RichText :text="r.reason" :space="space" />
        <button v-if="r.link" class="target" type="button" @click="openCitation({ kind:'page', space:r.link.space, slug:r.link.slug }, true)">
          {{ spaceName(r.link.space) }} / {{ r.link.slug }}
        </button>
      </article>
    </template>
  </VirtualList>
</template>

<style scoped>
.findings, article { display: grid; grid-template-columns: minmax(0,1fr); gap: 6px; }
article { padding: 12px 0; border-bottom: 1px solid var(--line); }
summary { cursor: pointer; }
p { margin: 0; }
.target { background: none; border: 0; padding: 0; text-align: left; justify-self: start; color: var(--accent); overflow-wrap: anywhere; font: inherit; cursor: pointer; }
.target:hover { text-decoration: underline; }
</style>
