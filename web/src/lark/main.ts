import { createApp } from "vue";
import { createRouter, createWebHashHistory } from "vue-router";
import "../styles.css";
import { compositionGuard } from "../lib/composition";

/**
 * The Feishu web app (`/lark/`, docs/v2/kernel/interactive-ui.md): opened from a card in Feishu's sidebar, it
 * signs in with the code Feishu gives (`tt.requestAccess`) and shows one question or view
 * (`#/ui/<id>`) with the same components as the main site. Any other path goes on to the main site
 * once signed in (LarkHome), its home page when there is none.
 */
const initialHash = location.hash;
const reception = initialHash.startsWith("#/reception/");
// A second signature opened in the same tab may only change the fragment. Never keep the previous host.
window.addEventListener("hashchange", () => {
  if (location.hash !== initialHash && (reception || location.hash.startsWith("#/reception/"))) location.reload();
});
if (reception) {
  // Visitors have no omem account. Do not start the normal Feishu login or read a stored token.
  void import("./Reception.vue").then(({ default: Page }) => createApp(Page).use(compositionGuard).mount("#app"));
} else {
  const router = createRouter({
    history: createWebHashHistory(),
    routes: [
      { path: "/ui/:id", component: () => import("../modules/asks/views/UiItem.vue") },
      { path: "/:rest(.*)*", component: () => import("./LarkHome.vue") },
    ],
  });
  // Load the JSSDK only on authenticated entries. A failed load still lets LarkApp offer browser login.
  const sdk = new Promise<void>(resolve => {
    const script = document.createElement("script");
    script.onload = script.onerror = () => resolve();
    script.src = "https://lf-scm-cn.feishucdn.com/lark/op/h5-js-sdk-1.5.48.js";
    document.head.append(script);
  });
  void Promise.all([import("./LarkApp.vue"), sdk]).then(([{ default: LarkApp }]) => {
    createApp(LarkApp).use(compositionGuard).use(router).mount("#app");
  });
}
