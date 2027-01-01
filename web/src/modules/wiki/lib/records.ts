import type { DataFile, DefinitionLayout } from "../../insights/lib/metrics";

export type RecordSummary = {
  slug: string;
  title: string;
  kind: "definitions" | "profiles" | "lines";
  group: string;
  summary: string;
  keywords: string[];
  updatedAt: string;
  sourceId?: string;
  table?: string;
  confirmed?: string | null;
  pending?: number;
  layout?: DefinitionLayout | null;
  nameIssues?: DataFile["nameIssues"];
  status?: string;
};
