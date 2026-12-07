import { writeFileSync } from "node:fs";
import { pgTextsearchSchema } from "../src/search/postgres-pg-textsearch-schema.ts";
writeFileSync(new URL("../schema/postgres/text-index-pg-textsearch.sql", import.meta.url), pgTextsearchSchema());
