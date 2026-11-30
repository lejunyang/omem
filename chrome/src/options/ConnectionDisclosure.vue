<script setup lang="ts">
import { DISCLOSURE_GROUPS, DISCLOSURE_SUMMARY, PRIVACY_POLICY_URL } from "../shared/data-disclosure";
import UiDisclosure from "../shared/ui/UiDisclosure.vue";

/**
 * 连接表单上、提交按钮上方的一块说明：连上 omem 以后扩展会发什么（Chrome 应用商店要求的披露）。
 * 一句常驻的概括 + 可折叠的三类明细（内容在 shared/data-disclosure.ts，对着代码核过），末尾写明点按钮即同意、链到隐私政策页。
 * 不另做同意卡、不存同意时间：添加连接本身就是本人点的。button 是表单提交按钮上的字，让那句“点「…」表示同意”和按钮对得上。
 */
defineProps<{ button: string }>();
</script>

<template>
  <div class="adm-disclose" data-testid="connection-disclosure">
    <p class="adm-disclose-lead">{{ DISCLOSURE_SUMMARY }}</p>
    <UiDisclosure summary="具体会发什么" data-testid="connection-disclosure-toggle">
      <div class="adm-disclose-groups" data-testid="connection-disclosure-detail">
        <section v-for="group in DISCLOSURE_GROUPS" :key="group.id" class="adm-disclose-group" :data-group="group.id">
          <h3>{{ group.title }}</h3>
          <ul>
            <li v-for="item in group.items" :key="item.title"><b>{{ item.title }}</b>：{{ item.text }}</li>
          </ul>
        </section>
      </div>
    </UiDisclosure>
    <p class="adm-disclose-agree">
      点「{{ button }}」表示你同意按上面的方式把这些内容发到这条连接的 omem。
      <a :href="PRIVACY_POLICY_URL" target="_blank" rel="noopener noreferrer" data-testid="connection-privacy-link">隐私政策</a>
    </p>
  </div>
</template>

<style>
.adm-disclose {
  display: grid;
  gap: 6px;
  min-width: 0;
  padding: 10px 12px;
  font-size: 12.5px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--sunken);
}
.adm-disclose-lead,
.adm-disclose-agree {
  min-width: 0;
  color: var(--ink-2);
  line-height: 1.55;
}
.adm-disclose-agree a {
  color: var(--accent);
  white-space: nowrap;
}
.adm-disclose-groups {
  display: grid;
  gap: 10px;
}
.adm-disclose-group h3 {
  margin-bottom: 4px;
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 600;
}
.adm-disclose-group ul {
  display: grid;
  gap: 4px;
  margin: 0;
  padding-left: 16px;
  color: var(--ink-2);
  line-height: 1.55;
}
.adm-disclose-group b {
  color: var(--ink);
  font-weight: 600;
}
</style>
