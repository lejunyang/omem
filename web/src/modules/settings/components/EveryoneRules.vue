<script setup lang="ts">
import { onMounted } from "vue";
import Skeleton from "../../../ui/Skeleton.vue";
import RuleList from "../../members/components/mine/RuleList.vue";
import RuleSheet from "../../members/components/mine/RuleSheet.vue";
import { provideMyMaterial } from "../../members/lib/use-my-material";

/**
 * 设置 → 采集 的全局规则：主人按条件给所有人定怎么处理，清单和编辑与账号页的个人规则是同一套组件。别的能看设置的人只能看。
 */
defineProps<{ readonly: boolean }>();
const { info, failed, load } = provideMyMaterial();
onMounted(load);
</script>

<template>
  <div id="set-capture-rules">
    <RuleList v-if="info" everyone :readonly="readonly">按条件给所有人定怎么处理，先于上面按类型的默认；每个人自己设过的先于它。从上往下取第一条对得上的。“自己设过的”是单独设的会话和文档、自己写的规则、自己给类型选过的处理方式。成员在自己的“采集设置”里看得到这些规则，改不了。</RuleList>
    <section v-else class="card set-card">
      <header class="set-card-head"><div class="set-card-title"><h3 class="set-title">全局规则</h3></div></header>
      <div v-if="failed" class="set-pad row wrap small"><span class="warn-text">没读到：{{ failed }}</span><button type="button" class="btn sm" @click="load">再试一次</button></div>
      <div v-else class="set-pad"><Skeleton :rows="2" /></div>
    </section>
    <RuleSheet />
  </div>
</template>
