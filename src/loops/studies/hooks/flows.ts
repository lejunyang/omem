// What a flow stage sees of studies (src/loops/flows/ports/object-ports.ts): the `trials` object, the
// direction still being tried on an item.
import { extend } from "../../../kernel/modules/extension-points.ts";
import { continuing } from "../store.ts";

extend("studies", "flowObjectKinds", {
  order: 20, kind: "trials", label: "试验",
  find: (app, item) => {
    const c = continuing(app, item.id);
    return c ? { ref: `trials:${c.direction.id}`, title: c.direction.goal, status: c.direction.state, done: false, link: `#/items/${item.id}` } : null;
  },
});
