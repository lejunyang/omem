import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

export const consumers: readonly ConsumerDeclaration[] = [{
  id: "topics.view", roles: [], runs: [],
  reads: [
    { kind: "topics", required: true }, { kind: "items", required: false },
    { kind: "flows", required: false }, { kind: "definitions", required: false },
    { kind: "sources", required: false }, { kind: "pages", required: false }, { kind: "asks", required: false },
  ],
  writes: [{ kind: "topics", required: true }, { kind: "asks", required: false }],
}];
