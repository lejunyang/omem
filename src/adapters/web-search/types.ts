export type Purpose = "general" | "code" | "academic" | "news";
export type Capability = "search" | "read" | "research";
export type SearchInput = { query: string; purpose?: Purpose; since?: string; domains?: string[]; limit: number; language?: string };
export type SearchResult = { title: string; url: string; snippet: string; published?: string; provider: string; extra?: Record<string, unknown> };
export type ReadResult = { title: string; url: string; text: string; provider: string; truncated?: boolean; note?: string };
export type ResearchDepth = "quick" | "standard" | "deep";
export type ResearchInput = { question: string; depth: ResearchDepth; domains?: string[] };
export type ResearchSource = { title: string; url: string };
export type ResearchPoll = { status: "pending" | "completed" | "failed"; text?: string; sources?: ResearchSource[]; error?: string };
export type WebProvider = {
  id: string;
  name: string;
  capabilities: Capability[];
  supports: { since: boolean; domains: boolean; language: boolean; limit: number };
  /** USD estimates, not the provider's invoice. */
  prices: { search?: number; read?: number; additionalResult?: number; research?: Record<ResearchDepth, number> };
  free: { description: string; period?: "day" | "month" | "once"; requests?: number; usd?: number; credits?: number; usdPerCredit?: number };
  docs: string;
  search?: (key: string, input: SearchInput) => Promise<SearchResult[]>;
  read?: (key: string, url: string) => Promise<ReadResult>;
  research?: {
    domains: "filter" | "preference" | "none";
    start: (key: string, input: ResearchInput) => Promise<string>;
    poll: (key: string, id: string) => Promise<ResearchPoll>;
  };
};
