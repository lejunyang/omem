<script setup lang="ts">
import { computed, ref } from "vue";
import { post } from "../../../../api";
import { toast } from "../../../../store";
import { confirmDialog } from "../../../../lib/dialog";
import { LEVEL_TEXT, confirmCloudProbe, confirmable, pendingProbe, probeFacts, type CloudLevel, type CloudProbe, type CloudProfileStatus } from "../../lib/security/cloud-tools";

/**
 * One cloud backend's level for one person (docs/v2/kernel/external-access.md “豆包按人探测和运行票”): the
 * level in effect (L0–L3) and the latest probe beside it, with 探测 and 确认. The owner's card uses
 * `/api/cloud-tools` (optionally for someone else, `userId`); a member's account page `/api/me/cloud-tools`.
 * From L2 up the server's `confirmation` is shown word for word before confirming.
 */
const props = defineProps<{
  status: CloudProfileStatus;
  name: string;
  /** The current callback address: a probe for another address cannot be confirmed. Null when not known (a member). */
  url?: string | null;
  /** `me`: the member's own endpoints. */
  mine?: boolean;
  userId?: string;
  /** Why 探测 cannot run now (no address), shown on the button. */
  probeBlocked?: string | null;
}>();
const emit = defineEmits<{ changed: [] }>();

const base = computed(() => (props.mine ? "/api/me/cloud-tools" : "/api/cloud-tools"));
const who = computed(() => (!props.mine && props.userId ? { userId: props.userId } : {}));
const level = computed<CloudLevel>(() => props.status.level ?? 0);
const active = computed(() => props.status.active ?? (props.status.probe?.confirmed ? props.status.probe : null));
/** A confirmed probe that no longer applies (address, backend or plugins changed since): kept for reference, not "in effect". */
const lapsed = computed(() => !!active.value && level.value < (active.value.level ?? 1));
const pending = computed(() => pendingProbe(props.status));
const canConfirm = computed(() => confirmable(pending.value, props.url ?? null));
const pendingTitle = computed(() => {
  const p = pending.value;
  if (!p) return "";
  if (!p.mode) return "最近一次探测 · 没通过";
  if (props.url && p.url !== props.url) return "最近一次探测 · 地址换过";
  return `最近一次探测 · L${p.level ?? 1} 等你确认`;
});
const levelTone = (l: CloudLevel) => (l >= 2 ? "accent" : l === 1 ? "ok" : "");

const probing = ref(false);
async function probe() {
  probing.value = true;
  try {
    const r = await post<CloudProbe>(`${base.value}/probe`, { backend: props.status.backend, ...who.value });
    toast(r.mode ? `${props.name}探测到 L${r.level ?? 1}，确认后生效` : `${props.name}探测没通过：${r.reason}`, r.mode ? "ok" : "error");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    probing.value = false;
    emit("changed");
  }
}
async function confirm() {
  const p = pending.value;
  if (!p) return;
  try {
    const done = await confirmCloudProbe(p, confirmDialog, () => post(`${base.value}/probe/confirm`, { backend: props.status.backend, id: p.id, ...who.value }));
    if (done) toast(`已确认${props.name}的 L${p.level ?? 1}`, "ok");
  } catch (e) {
    toast((e as Error).message, "error");
  }
  emit("changed");
}
</script>

<template>
  <div class="cl">
    <div class="cl-head">
      <span class="badge cl-level" :class="levelTone(level)">L{{ level }}</span>
      <span class="cl-what">{{ LEVEL_TEXT[level] }}</span>
      <span class="spacer" />
      <template v-if="!status.shared">
        <button v-if="canConfirm" class="btn sm primary" @click="confirm">确认</button>
        <button class="btn ghost sm" :disabled="probing || !!probeBlocked" :title="probeBlocked || '让这个后端在云端跑一次固定脚本，约一两分钟'" @click="probe">{{ probing ? "探测中…" : "探测" }}</button>
      </template>
      <span v-else class="small muted">由主人统一探测和确认</span>
    </div>
    <p v-if="status.reason" class="cl-reason small" :title="status.reason">现在：{{ status.reason }}</p>
    <div class="cl-cols">
      <section class="cl-col" :class="{ lapsed }" :aria-label="lapsed ? '确认过 · 现在不生效' : '生效中'">
        <h5>{{ lapsed ? "确认过 · 现在不生效" : "生效中" }}</h5>
        <dl v-if="active" class="cl-facts">
          <template v-for="f in probeFacts(active)" :key="`a-${f.label}`">
            <dt>{{ f.label }}</dt>
            <dd :class="f.tone && `t-${f.tone}`" :title="f.hint">{{ f.text }}</dd>
          </template>
        </dl>
        <p v-else class="small muted">还没确认过探测。</p>
      </section>
      <section v-if="pending && !status.shared" class="cl-col pending" :aria-label="pendingTitle">
        <h5>{{ pendingTitle }}</h5>
        <dl class="cl-facts">
          <template v-for="f in probeFacts(pending)" :key="`p-${f.label}`">
            <dt>{{ f.label }}</dt>
            <dd :class="f.tone && `t-${f.tone}`" :title="f.hint">{{ f.text }}</dd>
          </template>
        </dl>
      </section>
    </div>
  </div>
</template>

<style scoped>
.cl {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.cl-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}
.cl-level {
  font-family: var(--mono);
}
.cl-what {
  font-size: 13px;
  color: var(--ink-2);
}
.cl-reason {
  margin: 0;
  color: var(--muted);
}
.cl-cols {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 8px 16px;
  min-width: 0;
}
.cl-col {
  min-width: 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: var(--sunken);
}
.cl-col.lapsed {
  color: var(--muted);
}
.cl-col.pending {
  background: var(--warn-soft);
}
.cl-col h5 {
  margin: 0 0 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
}
.cl-facts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 2px 10px;
  margin: 0;
  font-size: 12px;
}
.cl-facts dt {
  color: var(--muted);
}
.cl-facts dd {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.t-ok {
  color: var(--ok);
}
.t-warn {
  color: var(--warn);
}
.t-muted {
  color: var(--muted);
}
</style>
