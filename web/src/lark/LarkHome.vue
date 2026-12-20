<script setup lang="ts">
import Skeleton from "../ui/Skeleton.vue";
import MessageAction from "./MessageAction.vue";
import { shortcutEntry } from "./shortcut";

// The workbench still lands on the main site. Only shortcut launches stay in the sidebar.
const action = shortcutEntry(new URLSearchParams(location.search));
if (!action) location.replace(`/${location.hash && location.hash !== "#/" ? location.hash : "#/"}`);
</script>

<template>
  <MessageAction v-if="action" :entry="action" />
  <Skeleton v-else :rows="4" />
</template>
