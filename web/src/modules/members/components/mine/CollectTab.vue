<script setup lang="ts">
import { COLLECT, SCOPE } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";
import DocChoices from "./DocChoices.vue";
import JudgeModel from "./JudgeModel.vue";
import KindDefaults from "./KindDefaults.vue";
import MaterialPlugins from "./MaterialPlugins.vue";
import RecentChats from "./RecentChats.vue";
import RuleList from "./RuleList.vue";

/** “收什么”：两件事各有几档、每种类型的默认、规则和判断它们的模型、最近的会话、单独设过的文档、正在看我材料的插件。 */
const { info } = useMyMaterial();
</script>

<template>
  <div class="stack">
    <div v-if="!info!.reads.connected" class="card pad connect">
      <div><strong>{{ info!.reads.expired ? "飞书的授权失效了" : "还没连上你的飞书" }}</strong><p class="small muted">{{ info!.reads.expired ? "重新授权以后，omem 接着上次的地方读。" : "连上以后，omem 才读得到你的会话和文档。规则可以先写好，连上就照着做。" }}</p></div>
      <router-link class="btn primary sm" to="/account?provider=lark">{{ info!.reads.expired ? "去重新授权" : "去连接飞书" }}</router-link>
    </div>
    <section class="card pad words">
      <div>
        <h3>怎么收</h3>
        <dl><template v-for="o in COLLECT" :key="o.value"><dt>{{ o.label }}</dt><dd>{{ o.hint }}</dd></template></dl>
      </div>
      <div>
        <h3>给谁看</h3>
        <dl><template v-for="o in SCOPE" :key="o.value"><dt>{{ o.label }}</dt><dd>{{ o.hint }}</dd></template></dl>
      </div>
      <p class="order">先看<b>单独设的</b>，再从上往下看<b>规则</b>，都没说到的按<b>类型的默认</b>。</p>
    </section>
    <KindDefaults />
    <RuleList />
    <JudgeModel />
    <RecentChats />
    <DocChoices />
    <MaterialPlugins />
  </div>
</template>

<style scoped>
.connect { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; border-color: var(--warn); background: var(--warn-soft); }
.connect > div { flex: 1 1 260px; min-width: 0; }
.connect p { margin: 2px 0 0; }
.words { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 28px; }
.words h3 { margin: 0 0 6px; font-size: 14px; font-weight: 650; }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 10px; margin: 0; font-size: 13px; line-height: 1.55; }
dt { font-weight: 550; white-space: nowrap; }
dd { margin: 0; color: var(--ink-2); }
.order { grid-column: 1 / -1; margin: 0; padding-top: 10px; border-top: 1px solid var(--line); font-size: 13px; color: var(--ink-2); }
.order b { font-weight: 600; color: var(--ink); }
@media (max-width: 720px) {
  .words { grid-template-columns: minmax(0, 1fr); }
}
</style>
