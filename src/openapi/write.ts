/**
 * `pnpm openapi [file]` (8.3, D-238): writes the OpenAPI document to a file (default
 * `openapi.json`), for the Android build and client generators. Needs only the environment
 * variables the API needs to start; it opens no connection.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../app";
import { documentOf } from "./document";

const JSON_INDENT = 2;
const target = resolve(process.argv[2] ?? "openapi.json");
writeFileSync(target, `${JSON.stringify(documentOf(createApp()), null, JSON_INDENT)}\n`);
process.stdout.write(`OpenAPI document written to ${target}\n`);
process.exit(0);
