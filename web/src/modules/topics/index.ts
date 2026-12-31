import { view } from "../../preload.js";
import type { WebModule } from "../types.js";

export const topics: WebModule = {
  id: "topics",
  routes: [view("/topics/:id?", () => import("./views/Topics.vue"), "/topics")],
  spaceChange: route => route.params.id ? "/topics" : null,
  nav: [{ after: "/wiki", to: "/topics", label: "专题", icon: "notebook", member: true }],
};
