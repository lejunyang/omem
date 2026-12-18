import { expect, it } from "vitest";
import { manifestSchema } from "../../../../src/kernel/modules/plugins/manifest.ts";

const base = { id: "example", name: "Fixture" };
const ordinary = { id: "editor", name: "Editor", command: "fixture" };
const member = { ...ordinary, id: "member-editor", memberModelSource: "source" };
it("normalizes strictly scoped member backends into the trusted manifest; ordinary backends stay unchanged", () => {
  expect(manifestSchema.parse({ ...base, backends: [ordinary], memberBackends: [member] }).backends)
    .toMatchObject([ordinary, member]);
  expect(manifestSchema.parse(base).backends).toEqual([]);
  for (const bad of [ordinary, { ...member, memberModelSource: "" }, { ...member, extra: true }])
    expect(manifestSchema.safeParse({ ...base, memberBackends: [bad] }).success).toBe(false);
  expect(manifestSchema.safeParse({ ...base, backends: [member], memberBackends: [member] }).success).toBe(false);
  expect(manifestSchema.safeParse({ ...base, backends: Array.from({ length: 20 }, (_, i) => ({ ...ordinary, id: "b" + i })),
    memberBackends: [member] }).success).toBe(false);
});
