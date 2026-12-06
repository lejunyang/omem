import { writeFileSync } from "node:fs";
import { bm25Schema } from "../src/search/postgres-bm25-schema.ts";
writeFileSync(new URL("../schema/postgres/text-index-bm25.sql", import.meta.url), bm25Schema());
