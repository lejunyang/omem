<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { del, get } from "../../../../api";
import { confirmDialog } from "../../../../lib/dialog";
import { accessLabel, grantScope, splitGrants, tilde, type SandboxGrant } from "../../lib/security/sandbox";
import { fmt } from "../../../../lib/time";
import { toast } from "../../../../store";
import Icon from "../../../../ui/Icon.vue";
import MonoLine from "../../../../ui/MonoLine.vue";
import RichText from "../../../../ui/RichText.vue";
import Skeleton from "../../../../ui/Skeleton.vue";

/**
 * 设置 → 安全 → 运行的沙箱 → 挂载授权 (`GET /api/security/sandbox/grants`, `DELETE …/:id`, src/kernel/agent/sandbox/sandbox-grants.ts):
 * the folders the owner agreed to open on a "blocked path" card. One line each: the path, read-only or
 * read-write, whose runs; under it when and from which run, why the agent asked, how often it was mounted.
 * Revoking asks first. Revoked ones fold away below. `users` and `spaces` name the ids (the id stands in).
 */
const props = defineProps<{ home: string | null; users: Record<string, string>; spaces: Record<string, string> }>();
const grants = ref<SandboxGrant[] | null>(null);
const loadError = ref("");
const busy = ref("");
const rowError = ref<Record<string, string>>({});
const showRevoked = ref(false);

async function load() {
  loadError.value = "";
  try {
    grants.value = (await get<{ grants: SandboxGrant[] }>("/api/security/sandbox/grants")).grants;
  } catch (e) {
    loadError.value = (e as Error).message;
  }
}
onMounted(load);

const lists = computed(() => splitGrants(grants.value ?? []));
const scopeOf = (g: SandboxGrant) => grantScope(g, props.users, props.spaces);
const when = (t: string | null) => (t ? fmt(t, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "");
const usage = (g: SandboxGrant) => (g.hits ? `挂过 ${g.hits} 次，最近 ${when(g.lastHitAt)}` : "还没挂过");

async function revoke(g: SandboxGrant) {
  const path = tilde(g.path, props.home);
  if (!(await confirmDialog("撤销这条挂载授权？", {
    message: `从下一轮运行起，${scopeOf(g)}的沙箱里不再挂 ${path}；正在跑的运行不受影响。之后再被挡住时，会重新发卡片问你。`,
    okText: "撤销", danger: true,
  }))) return;
  busy.value = g.id;
  rowError.value = { ...rowError.value, [g.id]: "" };
  try {
    const { grant } = await del<{ grant: SandboxGrant }>(`/api/security/sandbox/grants/${encodeURIComponent(g.id)}`);
    grants.value = (grants.value ?? []).map((x) => (x.id === grant.id ? grant : x));
    toast(`已撤销：${path}`, "ok");
  } catch (e) {
    rowError.value = { ...rowError.value, [g.id]: (e as Error).message };
  } finally {
    busy.value = "";
  }
}
</script>

<template>
  <div class="sg">
    <Skeleton v-if="!grants && !loadError" :rows="1" />
    <p v-else-if="loadError" class="sbx-err" role="alert">读不到挂载授权：{{ loadError }} <button type="button" class="lnk small" @click="load">重试</button></p>
    <template v-else-if="grants">
      <ul v-if="lists.active.length" class="sbx-list sg-list" aria-label="挂载授权">
        <li v-for="g in lists.active" :key="g.id" class="sg-item">
          <div class="sbx-line">
            <MonoLine :text="tilde(g.path, home)" />
            <span class="badge" :class="{ warn: g.access === 'rw' }">{{ accessLabel(g.access) }}</span>
            <button type="button" class="btn ghost sm" :disabled="!!busy" @click="revoke(g)">{{ busy === g.id ? "撤销中…" : "撤销" }}</button>
          </div>
          <p class="sg-meta">
            {{ scopeOf(g) }} · {{ when(g.createdAt) }} 同意<template v-if="g.runId"> · <RouterLink :to="`/runs/${g.runId}`">那次运行</RouterLink></template> · {{ usage(g) }}
          </p>
          <p v-if="g.reason" class="sg-meta sg-why">Agent 的原因：<RichText :text="g.reason" :lines="2" /></p>
          <p v-if="rowError[g.id]" class="sbx-err" role="alert">{{ rowError[g.id] }}</p>
        </li>
      </ul>
      <span v-else class="small muted">还没有挂载授权。运行在沙箱里读写某个目录被挡住时，omem 会发一张卡片问你要不要开放；你同意后，这个目录会记在这里，从下一轮运行起挂进去。</span>
      <div v-if="lists.revoked.length" class="sbx-fold">
        <button type="button" class="lnk small" :aria-expanded="showRevoked" aria-controls="sg-revoked" @click="showRevoked = !showRevoked">
          <Icon :name="showRevoked ? 'down' : 'right'" :size="13" />最近撤销的（{{ lists.revoked.length }} 条）
        </button>
        <ul v-if="showRevoked" id="sg-revoked" class="sbx-list sbx-state" aria-label="最近撤销的挂载授权">
          <li v-for="g in lists.revoked" :key="g.id" class="sg-item sg-revoked">
            <div class="sbx-line">
              <MonoLine :text="tilde(g.path, home)" />
              <span class="badge">{{ accessLabel(g.access) }}</span>
            </div>
            <p class="sg-meta">{{ scopeOf(g) }} · {{ when(g.createdAt) }} 同意，{{ when(g.revokedAt) }} 撤销 · {{ g.hits ? `挂过 ${g.hits} 次` : "没挂过" }}</p>
          </li>
        </ul>
      </div>
    </template>
  </div>
</template>

<style scoped>
.sg {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.sg-list {
  gap: 10px;
}
.sg-item {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.sg-item .badge {
  flex: none;
}
.sg-meta {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--muted);
}
.sg-meta a {
  color: var(--accent);
}
.sg-why {
  display: flex;
  min-width: 0;
}
.sg-why > :deep(.rich) {
  min-width: 0;
  flex: 1;
}
.sg-revoked .sbx-line :deep(code) {
  color: var(--muted);
}
</style>
