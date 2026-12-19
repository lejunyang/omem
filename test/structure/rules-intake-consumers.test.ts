import { afterEach, expect, it } from "vitest";
import "../../src/app/context-list.ts";
import { contextConsumers, registeredContextConsumers } from "../../src/kernel/modules/context-registry.ts";
import { consumerActive, contextState } from "../../src/kernel/modules/context-state.ts";
import { syncModules } from "../../src/kernel/modules/host.ts";
import { consumers as intake } from "../../src/loops/intake/consumers.ts";
import { consumers as rules } from "../../src/loops/rules/consumers.ts";

afterEach(() => { syncModules({}); });

it("规则和关注拆分后沿用原登记顺序，关闭时保留共用的消费者", () => {
  const ids = [
    "chat.reply-outcomes", ...intake.map(c => c.id), "commit-claim", "item-follow", "item-takeover",
    ...rules.map(c => c.id), "heartbeat",
  ];
  const shared = ["intake.items", "intake.metrics", "first-look", "rules.probes"];
  const owned = [
    ...intake.map(c => ({ owner: "intake", id: c.id })),
    ...rules.map(c => ({ owner: "rules", id: c.id })),
  ];
  expect(registeredContextConsumers().map(c => c.consumer.id).filter(id => owned.some(c => c.id === id))).toEqual(shared);
  for (const disabled of [[], ["rules"], ["intake"], ["rules", "intake"], []]) {
    syncModules({ modules: { disabled } });
    const stopped = owned.filter(c => disabled.includes(c.owner) && !shared.includes(c.id)).map(c => c.id);
    expect(contextState().stopped.filter(c => disabled.includes(c.owner)).map(c => c.id)).toEqual(stopped);
    for (const { id } of owned) expect(consumerActive(id), id).toBe(!stopped.includes(id));
    expect(contextConsumers().map(c => c.consumer.id).filter(id => ids.includes(id))).toEqual(ids.filter(id => !stopped.includes(id)));
  }
});
