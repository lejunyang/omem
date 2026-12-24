/** An agent that takes every turn and says nothing: for seeing what a run sends one (jobs/task-text.ts). */
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { AgentSideConnection, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

new AgentSideConnection(() => ({
  initialize: async () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }),
  authenticate: async () => ({}),
  newSession: async () => ({ sessionId: randomUUID() }),
  prompt: async () => ({ stopReason: "end_turn" }),
  cancel: async () => {},
}), ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
