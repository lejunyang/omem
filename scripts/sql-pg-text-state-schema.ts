import { writeFileSync } from "node:fs";
import { postgresTextStateDdl } from "../src/search/postgres-text-state.ts";
writeFileSync(new URL("../schema/postgres/text-index-state.sql", import.meta.url), postgresTextStateDdl);
