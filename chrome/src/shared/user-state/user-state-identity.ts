import { field, jsonPathParts } from "../../../../src/kernel/base/json-path.ts";
import { redactPageText } from "../recording/page-redaction.ts";
import { sensitiveKey, REDACTED } from "../recording/recording.ts";
import type { LoginIdentity } from "./user-state-settings.ts";

/** 仅允许标量身份名，避免对象或数组把响应中的其他字段一起带出。 */
export function userStateIdentityLabel(data: unknown, identity: LoginIdentity): { label: string } | undefined {
  const value = field(data, identity.path);
  if (value === null || value === undefined || !["string", "number", "boolean"].includes(typeof value)) return undefined;
  return { label: jsonPathParts(identity.path).some(sensitiveKey) ? REDACTED : redactPageText(String(value).slice(0, 200)).slice(0, 200) };
}
