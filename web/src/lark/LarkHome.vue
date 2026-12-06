<script setup lang="ts">
import Skeleton from "../components/Skeleton.vue";
import MessageAction from "./MessageAction.vue";

/**
 * The web app's home page (`/lark/`), signed in already (LarkApp). Opened from a message's “更多 → omem”
 * (Feishu adds `from=message_action` on the desktop, `required_launch_ability=message_action` on phones,
 * and `bdp_launch_query` on both) it is the message action page. Otherwise (the workbench, a link with
 * another path) it goes on to the same place on the main site, its home page when there is no path;
 * the session cookie is the same origin's, so no second login.
 */
const q = new URLSearchParams(location.search);
const action = q.has("bdp_launch_query") || q.get("from") === "message_action" || q.get("required_launch_ability") === "message_action";
if (!action) location.replace(`/${location.hash && location.hash !== "#/" ? location.hash : "#/"}`);
</script>

<template>
  <MessageAction v-if="action" />
  <Skeleton v-else :rows="4" />
</template>
