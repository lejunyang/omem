import { defineAsyncComponent } from "vue";
import { view } from "../../preload.js";
import type { WebModule } from "../types.js";

export const uiDesign: WebModule = {
  id: "uidesign",
  routes: [
    view("/uidesign/specs/:id?", () => import("../../views/UiDesignSpecs.vue"), "/uidesign"),
    view("/uidesign/briefs/:id?", () => import("../../views/UiDesignBriefs.vue"), "/uidesign/briefs"),
    view("/uidesign/protos/:id?", () => import("../../views/UiDesignProtos.vue"), "/uidesign/protos"),
    view("/uidesign/checks/:id?", () => import("../../views/UiDesignChecks.vue"), "/uidesign/checks"),
    { path: "/uidesign", redirect: "/uidesign/specs" },
  ],
  nav: [{ after: "/code", to: "/uidesign", label: "设计", icon: "compass", member: true }],
  preload: ["/uidesign", "/uidesign/briefs", "/uidesign/protos", "/uidesign/checks"],
  settings: [{ tab: "advance", keys: ["uidesign"], cards: ["uidesign-lint"] }],
  slots: {
    "settings:advance": { component: defineAsyncComponent(() => import("./LintSettings.vue")) },
    "space-settings": { title: "界面设计", component: defineAsyncComponent(() => import("../../components/UiDesignSpaceSettings.vue")) },
    account: { component: defineAsyncComponent(() => import("../../components/FigmaPluginPairing.vue")) },
    insights: { component: defineAsyncComponent(() => import("../../components/UiDesignInsights.vue")) },
  },
  // Keep the open tab, leave the object belonging to the previous space.
  spaceChange: (route) => route.params.id ? route.path.split("/").slice(0, 3).join("/") : null,
};
