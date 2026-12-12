/**
 * The Doubao OpenAPI user scopes, in a module of their own: the Feishu features (auth/features.ts) and the
 * bot check list them, and importing them from doubao.ts closed a cycle (doubao → … → lark-setup → features
 * → doubao) that broke any entry point loading doubao.ts first.
 */

/** What a chat turn needs. offline_access gives the refresh token. */
export const DOUBAO_SCOPES = [
  "doubao:session:write",
  "doubao:session:read",
  "doubao:session.event:write",
  "doubao:session.event:read",
  "doubao:session.message:read",
  "doubao:session.message.stream:read",
  "doubao:session.artifact:read",
  "doubao:file:write",
  "doubao:model:read",
  "doubao:project:read",
  "doubao:project:write",
  "doubao:session:list",
];
/** What a turn cannot run without; the rest of DOUBAO_SCOPES only some features use. */
export const DOUBAO_REQUIRED = ["doubao:session:write", "doubao:session.event:write", "doubao:session.message.stream:read"];
