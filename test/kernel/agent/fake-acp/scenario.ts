import type { AgentSideConnection, McpServer, PromptRequest } from "@agentclientprotocol/sdk";

export type FixScript = { turns: ({ write: string; text: string } | { remove: string })[][]; at: number };

export interface Scenario {
  p: PromptRequest;
  prompt: string;
  say: (text: string) => Promise<void>;
  conn: AgentSideConnection;
  sessions: Map<string, McpServer[]>;
  cwds: Map<string, string>;
  fixScripts: Map<string, FixScript>;
  resumed: Set<string>;
  state: { model: string; mode: string };
}
