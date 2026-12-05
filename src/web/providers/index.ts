import { anysearch } from "./anysearch.ts";
import { exa } from "./exa.ts";
import { tavily } from "./tavily.ts";
import { brave } from "./brave.ts";
import { serper } from "./serper.ts";
import { jina } from "./jina.ts";
import { parallel } from "./parallel.ts";
import { gemini } from "./gemini.ts";
import type { WebProvider } from "../types.ts";

export const providers: readonly WebProvider[] = [anysearch, exa, tavily, brave, serper, jina, parallel, gemini];
