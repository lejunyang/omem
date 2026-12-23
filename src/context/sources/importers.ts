import type { App } from "../../core/app.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import type { CaptureFilter } from "../../kernel/identity/capture/rules.ts";
import type { UpsertResult } from "./store.ts";

export type SourceImportOptions = {
  userId: string;
  depth?: number;
  archive?: boolean;
} & Partial<CaptureFilter>;
export type SourceImportResult = UpsertResult & {
  related?: string[];
  missing?: { url: string; title: string; error: string }[];
};
export type SourceImporter = {
  match(url: string): boolean;
  import(app: App, spaceId: string, url: string, opts: SourceImportOptions): Promise<SourceImportResult>;
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    sourceImporters: SourceImporter;
  }
}

export const sourceImporters = (): SourceImporter[] => extensions("sourceImporters");
