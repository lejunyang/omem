// Loaded with the wiki module's code (src/app/module-code.ts): the implementations its manifest calls synchronously.
import { runCoverage } from "../coverage.ts";
import "../records/pulled.ts";
import { bound } from "./bound.ts";

bound.runCoverage = runCoverage;
