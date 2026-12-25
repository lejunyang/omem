<script setup lang="ts">
import { computed, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { moduleOn } from "../../../lib/caps";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import { useMyMaterial } from "../../members/lib/use-my-material";
import Checks from "../../members/components/mine/Checks.vue";
import NotKept from "../../members/components/mine/NotKept.vue";
import BlockList from "./BlockList.vue";
import ErasureList from "./ErasureList.vue";
import ErasureSheet from "./ErasureSheet.vue";
import RequestList from "./RequestList.vue";

/**
 * “采集设置 → 记录”：删过的、不再采集的、提过的申请，因为设置没采集的（只在接了飞书时有），和插件、账号密码的识别处理过的。看哪一份、打开哪次删除的
 * 回执都记在地址里（`list`、`erasure`），后退能关掉。
 */
const route = useRoute(), router = useRouter();
/** 没采集的那一份要对着他的规则说是哪一条。 */
const { info, failed, load } = useMyMaterial();
type List = "deleted" | "blocks" | "requests" | "skipped" | "checks";
const LISTS: { value: List; label: string }[] = [{ value: "deleted", label: "删过的" }, { value: "blocks", label: "不再采集" }, { value: "requests", label: "申请删除" }, ...(moduleOn("lark") ? [{ value: "skipped" as const, label: "没采集的" }] : []), { value: "checks", label: "处理过的" }];
const list = computed(() => LISTS.find((l) => l.value === route.query.list)?.value ?? "deleted");
const open = computed(() => (typeof route.query.erasure === "string" ? route.query.erasure : ""));
const go = (to: List) => router.replace({ query: { section: "mine", tab: "log", ...(to === "deleted" ? {} : { list: to }) } });
let pushed = false;
function show(id: string) {
  pushed = true;
  void router.push({ query: { ...route.query, erasure: id } });
}
function close() {
  if (pushed) return void ((pushed = false), router.back());
  const { erasure: _gone, ...rest } = route.query;
  void router.replace({ query: rest });
}
const shown = ref<{ reload?: () => void } | null>(null);
</script>

<template>
  <div class="stack">
    <UiSegmented :model-value="list" size="sm" class="lists" aria-label="看哪些记录" :options="LISTS" @change="go" />
    <ErasureList v-if="list === 'deleted'" ref="shown" @open="show" />
    <BlockList v-else-if="list === 'blocks'" ref="shown" @open="show" />
    <RequestList v-else-if="list === 'requests'" />
    <Checks v-else-if="list === 'checks'" />
    <NotKept v-else-if="info" />
    <div v-else-if="failed" class="card pad row wrap"><span class="warn-text small">没读到你的设置：{{ failed }}</span><button type="button" class="btn sm" @click="load">再试一次</button></div>
    <Skeleton v-else :rows="4" />
    <ErasureSheet v-if="open" :id="open" @close="close" @changed="shown?.reload?.()" />
  </div>
</template>

<style scoped>
.lists { justify-self: start; max-width: 100%; }
</style>
