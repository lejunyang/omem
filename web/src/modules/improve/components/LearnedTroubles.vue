<script setup lang="ts">
import { onMounted, ref } from "vue";
import { del, get } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { fmt } from "../../../lib/time";
import { toast } from "../../../store";
import SetCard from "../../settings/components/SetCard.vue";

/**
 * What omem learned from the agent's reports about failed commands (docs/v2/kernel/credentials.md “从报告里学”): one
 * credential plugin's examples under its card in 设置 → 插件 (`plugin`), or those of commands no plugin owns in
 * 设置 → 安全 (no `plugin`). One row each: the program and command, why it failed, the output it rests on (one
 * line, expandable), how often it was used; the owner may delete one. Nothing shows while there are none. With
 * `plugin`, also where a proposal to change the plugin's rules stands.
 */
type Kind = "denied" | "expired" | "unauthenticated";
type Example = { id: string; program: string; words: string; kind: Kind; excerpt: string; evidence: string; applyPrefix: string | null;
  confirmedAt: string; hits: number; lastHitAt: string | null; covered: boolean };
type Proposal = { state: "asked" | "running" | "declined" | "text"; runId: string | null; repo: string | null; examples: number; at: string };
const props = defineProps<{ plugin?: string }>();
const data = ref<{ examples: Example[]; proposal: Proposal | null } | null>(null);
const open = ref<Record<string, boolean>>({});
const KIND: Record<Kind, string> = { denied: "没有权限", expired: "登录过期", unauthenticated: "没登录" };

async function load() {
  try {
    data.value = await get(`/api/command-troubles/learned?${props.plugin ? `plugin=${encodeURIComponent(props.plugin)}` : "host=1"}`);
  } catch {
    // Only the owner reads these; anyone else simply does not see the list.
    data.value = null;
  }
}
const when = (t: string | null) => (t ? fmt(t, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "");
async function remove(e: Example) {
  const ok = await confirmDialog("删掉这个例子？", {
    message: `${e.program} 再输出“${e.excerpt}”时，omem 不再直接认成${KIND[e.kind]}，又要助手读输出后报告。同样的证据不会马上让它学回来。`,
    okText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await del(`/api/command-troubles/learned/${e.id}`);
    if (data.value) data.value.examples = data.value.examples.filter((x) => x.id !== e.id);
  } catch (err) {
    toast((err as Error).message, "error");
  }
}
onMounted(load);
</script>

<template>
  <template v-if="data && (data.examples.length || data.proposal?.state === 'asked' || data.proposal?.state === 'running')">
    <!-- Under a plugin's card a small section; in 设置 → 安全 a card of its own. -->
    <component :is="plugin ? 'section' : SetCard" v-bind="plugin ? { class: 'sub learned' } : { id: 'set-learned-troubles', title: '学到的命令失败原因' }">
      <h4 v-if="plugin">学到的例外</h4>
      <p v-if="plugin" class="muted small">插件的代码没认出、助手报告过、之后又被结果证实的失败原因。同样的输出 omem 直接认出，不用再报告。</p>
      <template v-if="!plugin" #help>助手报告过、之后又被结果证实的命令失败原因。同样的输出 omem 直接认出，不用再报告；删掉的不再用。</template>
      <div class="lt-wrap" :class="{ 'set-pad': !plugin }">
        <ul class="lt-list">
          <li v-for="e in data.examples" :key="e.id" class="lt-row">
            <div class="lt-head">
              <code class="lt-cmd" :title="`${e.program} ${e.words}`">{{ e.words ? `${e.program} ${e.words}` : e.program }}</code>
              <span class="badge" :class="{ warn: e.kind === 'denied' }">{{ KIND[e.kind] }}</span>
              <span v-if="e.covered" class="badge" title="插件的代码现在自己认得出这种输出">插件已认得</span>
              <span class="lt-use muted small">{{ e.hits ? `认出 ${e.hits} 次 · ${when(e.lastHitAt)}` : `记于 ${when(e.confirmedAt)}` }}</span>
            </div>
            <button class="btn ghost sm danger lt-remove" :aria-label="`删掉 ${e.program} 的这个例子`" @click="remove(e)">删除</button>
            <span class="lt-excerpt" :class="{ full: open[e.id] }" :title="open[e.id] ? undefined : e.excerpt">{{ e.excerpt }}</span>
            <button class="btn ghost sm lt-toggle" :aria-expanded="!!open[e.id]" @click="open[e.id] = !open[e.id]">{{ open[e.id] ? "收起" : "展开" }}</button>
            <p v-if="open[e.id]" class="muted small lt-evidence">
              {{ e.evidence }}<template v-if="e.applyPrefix">；申请链接取输出里以 {{ e.applyPrefix }} 开头的那个</template>
            </p>
          </li>
        </ul>
        <p v-if="data.proposal?.state === 'asked'" class="small lt-proposal">
          攒了 {{ data.proposal.examples }} 个例子，已问你要不要让 Agent 改插件的规则，在<RouterLink to="/">工作页</RouterLink>的“需要你处理”里回答。
        </p>
        <p v-else-if="data.proposal?.state === 'running' && data.proposal.runId" class="small lt-proposal">
          Agent 正在改插件的规则（{{ data.proposal.examples }} 个例子）：<RouterLink :to="`/runs/${data.proposal.runId}`">看编码交办</RouterLink>，改完交你评审，不会自动合并。
        </p>
      </div>
    </component>
  </template>
</template>

<style scoped>
section.learned {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  min-width: 0;
}
.lt-wrap {
  min-width: 0;
}
section.learned h4 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.lt-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.lt-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max-content;
  gap: 4px 8px;
  align-items: center;
  padding: 8px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.lt-row:first-child {
  border-top: 0;
}
.lt-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.lt-cmd {
  min-width: 0;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lt-use {
  margin-left: auto;
}
.lt-remove {
  align-self: end;
}
.lt-toggle {
  color: var(--accent);
  align-self: start;
}
.lt-excerpt {
  min-width: 0;
  font-family: var(--mono);
  font-size: 12.5px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lt-excerpt.full {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.lt-evidence {
  grid-column: 1 / -1;
  margin: 0;
}
.lt-proposal {
  margin-top: 6px;
}
</style>
