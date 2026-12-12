import { writeFileSync } from "node:fs";
import { postgresTextSchema } from "../src/context/search/postgres/postgres-text-schema.ts";
writeFileSync(new URL("../schema/postgres/text-index.sql", import.meta.url), postgresTextSchema());
