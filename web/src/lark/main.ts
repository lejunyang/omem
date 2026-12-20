import { createApp } from "vue";
import { createRouter, createWebHashHistory } from "vue-router";
import "../styles.css";
import { compositionGuard } from "../lib/composition";
import LarkApp from "./LarkApp.vue";

/**
 * The Feishu web app (`/lark/`, docs/v2/kernel/interactive-ui.md): opened from a card in Feishu's sidebar, it
 * signs in with the code Feishu gives (`tt.requestAccess`) and shows one question or view
 * (`#/ui/<id>`) with the same components as the main site. Any other path goes on to the main site
 * once signed in (LarkHome), its home page when there is none.
 */
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    { path: "/ui/:id", component: () => import("../modules/asks/views/UiItem.vue") },
    { path: "/:rest(.*)*", component: () => import("./LarkHome.vue") },
  ],
});
createApp(LarkApp).use(compositionGuard).use(router).mount("#app");
