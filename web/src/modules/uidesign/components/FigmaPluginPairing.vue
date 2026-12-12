<script setup lang="ts">
import { onMounted, ref } from "vue";
import { del, get, post } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { fmtTime, toast } from "../../../store";
import MonoLine from "../../../components/MonoLine.vue";

/**
 * 账号页 → Figma 插件 (src/loops/uidesign/figma-plugin/): make a pairing code to paste into omem's Figma
 * plugin, see the plugins paired to me (last seen, the file they had open, open now or not), revoke one.
 * Every person pairs their own; nothing here is shared.
 */
type Pairing = {
  id: string; label: string; pairedAt: string | null; lastSeenAt: string | null; fileName: string | null; page: string | null; version: string | null;
  open: { fileName: string; page: string }[];
};
const pairings = ref<Pairing[] | null>(null);
const code = ref<{ code: string; expiresAt: string } | null>(null);
const making = ref(false);

async function load() {
  try {
    pairings.value = (await get<{ pairings: Pairing[] }>("/api/uidesign/figma-plugin/pairings")).pairings;
  } catch {
    pairings.value = null;
  }
}
async function makeCode() {
  making.value = true;
  try {
    code.value = await post<{ code: string; expiresAt: string }>("/api/uidesign/figma-plugin/codes", {});
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    making.value = false;
  }
}
async function revoke(p: Pairing) {
  const what = p.label || p.fileName || "这个插件";
  if (!(await confirmDialog(`作废“${what}”的配对？`, { message: "那个插件马上连不上 omem，助手也不能再经它读写画布。要再用就重新生成配对码。", okText: "作废", danger: true }))) return;
  try {
    await del(`/api/uidesign/figma-plugin/pairings/${encodeURIComponent(p.id)}`);
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
onMounted(load);
</script>

<template>
  <div v-if="pairings" class="card pad stack figma-plugin">
    <div class="row wrap">
      <strong>Figma 插件</strong>
      <span v-if="pairings.some((p) => p.open.length)" class="badge ok">开着</span>
      <span class="spacer" />
      <button class="btn sm" :disabled="making" @click="makeCode">生成配对码</button>
    </div>
    <p class="muted small">在 Figma 里装上 omem 插件、粘进配对码后，助手能读你选中的图层、在“AI 草稿”页画图、把检查问题标到稿子上；要改已有图层时，插件里会先列出来等你点“执行”。只在插件开着时可用，只动你自己开着的文件，不能共享给别人。</p>
    <div v-if="code" class="stack tight code-box">
      <MonoLine :text="code.code" copy />
      <span class="muted small">{{ fmtTime(code.expiresAt) }} 前有效，只能用一次。在 Figma 里打开 omem 插件，把它粘进去。</span>
    </div>
    <p v-if="!pairings.length" class="muted small">还没有配对过插件。</p>
    <div v-for="p in pairings" :key="p.id" class="row wrap feature">
      <div class="stack tight grow">
        <span class="ellipsis" :title="p.label || p.fileName || ''">{{ p.label || (p.fileName ? `「${p.fileName}」` : "Figma 插件") }}</span>
        <span class="muted small">
          <template v-if="p.open.length">开着：{{ p.open.map((o) => `「${o.fileName}」· ${o.page}`).join("，") }}</template>
          <template v-else>{{ p.lastSeenAt ? `最近一次连上 ${fmtTime(p.lastSeenAt)}` : "配对后还没连上过" }}<template v-if="p.fileName">，当时开着「{{ p.fileName }}」</template></template>
          <template v-if="p.version"> · 插件 {{ p.version }}</template>
        </span>
      </div>
      <span class="spacer" />
      <button class="btn ghost sm danger" @click="revoke(p)">作废</button>
    </div>
  </div>
</template>

<style scoped>
.figma-plugin .code-box { padding: 8px 10px; border-radius: var(--radius-sm); background: var(--sunken); }
.figma-plugin .code-box :deep(code) { font-size: 16px; letter-spacing: 0.08em; }
.figma-plugin .grow { min-width: 0; flex: 1 1 200px; }
.figma-plugin .ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
