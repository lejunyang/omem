import { defineAsyncComponent } from "vue";
import { view } from "../../preload.js";
import type { WebModule } from "../types.js";

export const tracking: WebModule = {
  id: "tracking",
  routes: [view("/tracking/:space", () => import("./views/Tracking.vue"), "/tracking")],
  // Reached from the space settings, the account page of a space's manager, and the work and items pages: no nav entry.
  open: ["/tracking"],
  preload: ["/tracking"],
  slots: {
    "space-settings": { title: "团队跟踪", component: defineAsyncComponent(() => import("./components/TrackingSpaceLink.vue")) },
    work: { component: defineAsyncComponent(() => import("./components/TrackingEntries.vue")) },
    items: { component: defineAsyncComponent(() => import("./components/TrackingEntries.vue")) },
  },
};
