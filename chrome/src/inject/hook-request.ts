import type { MockRule } from "../shared/mock-rules.ts";
import type { MockScriptOutput } from "../shared/mock-script.ts";
import type { HeaderPair } from "../shared/network.ts";

export type Remember = (method: string, url: string) => void;
export type Candidates = (url: string) => Promise<MockRule[]>;
export type MockFor = (
  candidates: MockRule[],
  request: { method: string; url: string; headers: Record<string, string>; body: string },
  response: { status: number; headers: HeaderPair[]; readBody: () => Promise<string> }
) => Promise<MockScriptOutput | null>;

export function absoluteUrl(value: string | URL): string {
  try {
    return new URL(String(value), location.href).href;
  } catch {
    return String(value);
  }
}
