import { inject } from "vitest";
import { setSqlThreadEntry } from "../src/data/sql-parse-pool.js";

// The validator's thread, as tests/sql-thread.global.ts bundled it for this run.
setSqlThreadEntry(new URL(inject("sqlThreadEntry")));
