<script setup lang="ts">
import { computed } from "vue";
import { ownerCalled } from "../../../../lib/owner-name";
import { state } from "../../../../store";
import { COLLECT, SCOPE } from "../../lib/my-material";
import { useMyMaterial } from "../../lib/use-my-material";
import DocChoices from "./DocChoices.vue";
import JudgeModel from "./JudgeModel.vue";
import KindDefaults from "./KindDefaults.vue";
import MaterialPlugins from "./MaterialPlugins.vue";
import RecentChats from "./RecentChats.vue";
import RuleList from "./RuleList.vue";

/** “采集哪些内容”：两件事各有几档、每种类型的默认、规则（自己的，和主人写给所有人的）和判断它们的模型、最近的会话、单独设过的文档、正在看我材料的插件。 */
const { info } = useMyMaterial();
const owner = ownerCalled(state.me);
const everyone = computed(() => info.value!.everyone.some((r) => r.enabled));
/** 本人那一层类型默认就是全局的；没有全局规则的成员不用知道有这一层。 */
const steps = computed(() => ["单独设的会话和文档", "我的规则，从上往下", ...(info.value!.reads.host ? ["全局规则，从上往下"] : everyone.value ? ["你给某一类选过的处理方式", "全局规则，从上往下"] : []), "按类型的默认"]);
</script>

<template>
  <div class="stack">
    <div v-if="!info!.reads.connected" class="card pad connect">
      <div><strong>{{ info!.reads.expired ? "飞书的授权失效了" : "还没连上你的飞书" }}</strong><p class="small muted">{{ info!.reads.expired ? "重新授权以后，omem 接着上次的地方读。" : "连上以后，omem 才读得到你的会话和文档。规则可以先写好，连上就照着做。" }}</p></div>
      <router-link class="btn primary sm" to="/account?provider=lark">{{ info!.reads.expired ? "去重新授权" : "去连接飞书" }}</router-link>
    </div>
    <section class="card pad intro">
      <p>omem 用你的飞书账号读聊天、文档、日程和妙记，存进你的个人空间，助手回答你时就能用上。每份内容定两件事：</p>
      <ul>
        <li><b>怎么处理</b>：存不存，要不要再整理成记忆、事项和 Wiki。</li>
        <li><b>谁能看到</b>：只有你，还是同事也查得到，或者可以移进团队空间。</li>
      </ul>
      <p>几处都说到同一份内容时，排在前面的算：</p>
      <ol class="steps"><li v-for="s in steps" :key="s">{{ s }}</li></ol>
      <p v-if="info!.reads.host" class="small muted">全局规则和按类型的默认在 <router-link to="/settings?card=capture-rules">设置 → 采集</router-link> 里改，没另设的成员也按它们来。“我的规则”只管你自己这一份。</p>
      <p v-else class="small muted">你没选过的类型，按{{ owner }}定的默认来；你在这里设的盖过它。{{ owner }}设成必须经过的处理插件，你关不掉。</p>
      <details class="small">
        <summary>每一档是什么意思</summary>
        <div class="words">
          <div><h3>怎么处理</h3><dl><template v-for="o in COLLECT" :key="o.value"><dt>{{ o.label }}</dt><dd>{{ o.hint }}</dd></template></dl></div>
          <div><h3>谁能看到</h3><dl><template v-for="o in SCOPE" :key="o.value"><dt>{{ o.label }}</dt><dd>{{ o.hint }}</dd></template></dl></div>
        </div>
      </details>
    </section>
    <KindDefaults />
    <RuleList />
    <RuleList v-if="everyone" everyone readonly>
      <template v-if="info!.reads.host">你写给所有人的，对你自己也生效，排在“我的规则”后面。在 <router-link to="/settings?card=capture-rules">设置 → 采集</router-link> 里改。</template>
      <template v-else>{{ owner }}写给所有人的，对你采集的这一份也生效，你改不了它。想让某些内容不按它来，写一条自己的规则，或者单独设那个会话。</template>
    </RuleList>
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
.intro { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; font-size: 14px; line-height: 1.7; }
.intro p, .intro ul { margin: 0; }
.intro ul { padding-left: 20px; }
.intro b { font-weight: 600; }
/* The order things are looked at in, one after the other. */
.steps { display: flex; flex-wrap: wrap; gap: 6px 10px; margin: 0; padding: 0; list-style: none; counter-reset: step; }
.steps li { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px 3px 4px; border-radius: 999px; background: var(--sunken); font-size: 13px; counter-increment: step; }
.steps li::before { content: counter(step); display: grid; place-items: center; width: 18px; height: 18px; border-radius: 50%; background: var(--panel); font-size: 12px; color: var(--ink-2); }
.intro summary { width: fit-content; cursor: pointer; color: var(--muted); }
.words { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 28px; margin-top: 10px; }
.words h3 { margin: 0 0 6px; font-size: 13px; font-weight: 650; }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 10px; margin: 0; font-size: 13px; line-height: 1.55; }
dt { font-weight: 550; white-space: nowrap; }
dd { margin: 0; color: var(--ink-2); }
@media (max-width: 720px) {
  .words { grid-template-columns: minmax(0, 1fr); }
}
</style>
