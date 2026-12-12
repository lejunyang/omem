<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get } from "../../../../api";
import type { CloudProfileStatus } from "../../lib/security/cloud-tools";
import CloudLevelPanel from "./CloudLevelPanel.vue";
import HelpText from "../../../../ui/HelpText.vue";

/**
 * 账号页 → 云端 AI 的级别 (`GET /api/me/cloud-tools`): the level in effect for this person. The probe and
 * its confirmation are the owner's, shared by everyone who authorized Doubao (read only here). Nothing
 * shows on a server without the route or without cloud backends.
 */
const profiles = ref<CloudProfileStatus[] | null>(null);
async function load() {
  try {
    profiles.value = (await get<{ profiles: CloudProfileStatus[] }>("/api/me/cloud-tools")).profiles;
  } catch {
    profiles.value = null;
  }
}
onMounted(load);
</script>

<template>
  <template v-if="profiles?.length">
    <h2 class="section-title">云端 AI 的级别</h2>
    <HelpText>豆包这类云端 AI 用你自己的授权跑，能做什么按主人确认过的探测分级：L1 调允许的云端工具，L2 以你的身份调全部角色工具，L3 再加编码和评审。云端环境大家都一样，由主人统一探测和确认，你授权豆包后就按这个级别用。L2 起它能以你的身份操作飞书，这一点 omem 拦不住，派什么活由主人设的任务类别控制。</HelpText>
    <div v-for="p in profiles" :key="p.backend" class="card pad stack">
      <strong>{{ p.name ?? p.backend }}</strong>
      <CloudLevelPanel :status="p" :name="p.name ?? p.backend" mine @changed="load" />
    </div>
  </template>
</template>
