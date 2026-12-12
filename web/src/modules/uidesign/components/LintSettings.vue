<script setup lang="ts">
import SetCard from "../../../components/SetCard.vue";
import SetRow from "../../../components/SetRow.vue";
import UiCheckbox from "../../../components/UiCheckbox.vue";
import { useSettings } from "../../../views/settings/ctx";

const { config, load, saveConfig } = useSettings();
</script>

<template>
  <SetCard id="set-uidesign-lint" title="交任务时查界面规范" :keys="['uidesign']">
    <template #help>编码任务改了样式或组件文件、仓库所在空间又有设计规范时，交这一项（finish_task）前宿主按规范查改过的行：有错误的不算完成，编码 Agent 照建议改；连着挡了三次第四次放行，并在这一项上写明没过。只有提醒的照常完成，提醒附在这一项上。规范读不了时不挡，写明没查。</template>
    <SetRow label="交任务时查界面规范">
      <UiCheckbox :model-value="config.uidesign?.lintOnFinish !== false" switch aria-label="交任务时查界面规范" @change="(v) => saveConfig({ uidesign: { ...(config.uidesign ?? {}), lintOnFinish: v } }, v ? '编码交任务时按界面规范查改过的行' : '编码交任务时不再查界面规范').then(() => load())" />
    </SetRow>
  </SetCard>
</template>
