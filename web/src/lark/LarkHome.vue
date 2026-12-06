<script setup lang="ts">
import Skeleton from "../components/Skeleton.vue";

/**
 * The web app opened without a question or view to show (from the workbench, or a link with another
 * path): signed in already (LarkApp), so it goes on to the same place on the main site — its home
 * page when there is no path. The session cookie is the same origin's, so no second login.
 */
location.replace(`/${location.hash && location.hash !== "#/" ? location.hash : "#/"}`);
</script>

<template>
  <Skeleton :rows="4" />
</template>
