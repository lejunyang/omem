<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { del } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import MoreMenu from "../../../ui/MoreMenu.vue";
import { scopeQuery, type EraseScope } from "../../../../../src/kernel/base/erase-scope";
import { deletesAtOnce, type EraseRight } from "../lib/erasure";
import RequestSheet from "./RequestSheet.vue";

/**
 * 材料页上的删除。能删的去看会影响什么再确认（views/Erase.vue）：会话可以整个删、选几条、选一段时间。别人采的只能申请，
 * 别人也采了的只撤自己那份。omem 自己的产物没人引用时直接删。`pick`：让聊天视图开始选消息。
 */
const props = defineProps<{ source: { id: string; title: string; kind: string }; right?: EraseRight; citedBy: readonly unknown[]; /** 聊天视图开着，能逐条选。 */ canPick: boolean }>();
const emit = defineEmits<{ pick: []; removed: [] }>();
const router = useRouter();
const chat = computed(() => props.source.kind === "chat");
const mine = computed(() => props.right === "own" || props.right === "manage");
const asking = ref(false);
const look = (scope: EraseScope) => void router.push({ path: "/erase", query: scopeQuery(scope) });
const whole = () => look(chat.value ? { kind: "chat", source: props.source.id } : { kind: "sources", sources: [{ id: props.source.id }] });
async function remove() {
  if (!deletesAtOnce(props.source, props.citedBy)) return whole();
  if (!(await confirmDialog(`删除「${props.source.title}」？`, { message: "这是 omem 自己生成的，没有别的内容引用它。删了找不回来。", okText: "删除", danger: true }))) return;
  try {
    await del(`/api/sources/${props.source.id}`);
    emit("removed");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
</script>

<template>
  <MoreMenu v-if="chat && (mine || right === 'apply')" :label="mine ? '删除' : '申请删除'" icon="trash">
    <template #default="{ pick }">
      <template v-if="mine">
        <button v-if="canPick" type="button" role="menuitem" @click="pick(() => emit('pick'))">选几条消息删</button>
        <button type="button" role="menuitem" @click="pick(() => router.push({ path: '/erase', query: { within: source.id } }))">删一段时间的</button>
        <button type="button" role="menuitem" class="danger" @click="pick(whole)">删整个会话</button>
      </template>
      <template v-else>
        <button v-if="canPick" type="button" role="menuitem" @click="pick(() => emit('pick'))">选几条申请删除</button>
        <button type="button" role="menuitem" @click="pick(() => (asking = true))">申请删我说的和提到我的</button>
      </template>
    </template>
  </MoreMenu>
  <button v-else-if="mine" type="button" class="btn ghost sm icon danger" title="删除" aria-label="删除" @click="remove"><Icon name="trash" :size="14" /></button>
  <button v-else-if="right === 'shared'" type="button" class="btn ghost sm" title="别人也采了这一份，只撤你自己那份" @click="whole">撤掉我那份</button>
  <button v-else-if="right === 'apply'" type="button" class="btn ghost sm" title="这份是别人采进来的" @click="asking = true">申请删除</button>
  <RequestSheet v-if="asking" :source="source.id" :title="source.title" :chat="chat" @close="asking = false" />
</template>
