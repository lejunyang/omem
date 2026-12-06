<script setup lang="ts">
import { onMounted, ref } from "vue";
import { get } from "../api";
import type { CloudProfileStatus } from "../lib/cloud-tools";
import CloudLevelPanel from "./CloudLevelPanel.vue";
import HelpText from "./HelpText.vue";

/**
 * 账号页 → 云端 AI 的级别 (`GET /api/me/cloud-tools`): a person's own probes of the cloud backends
 * (Doubao runs with each person's own token), what level is in effect, and the latest result waiting for
 * them to confirm. Nothing shows on a server without the route or without cloud backends.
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
    <HelpText>豆包这类云端 AI 用你自己的令牌跑，能做什么按你确认过的探测分级：L1 调允许的云端工具，L2 以你的身份调全部角色工具，L3 再加编码和评审。探测让后端在云端跑一次固定脚本，宿主按收到的请求判定级别，结果变了要你确认才生效。L2 起它能以你的身份操作飞书，这一点 omem 拦不住，派什么活由 omem 的主人设的任务类别控制。</HelpText>
    <div v-for="p in profiles" :key="p.backend" class="card pad stack">
      <strong>{{ p.name ?? p.backend }}</strong>
      <CloudLevelPanel :status="p" :name="p.name ?? p.backend" mine @changed="load" />
    </div>
  </template>
</template>
