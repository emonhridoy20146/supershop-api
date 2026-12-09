import { PERMISSIONS } from "@supershop/shared";
import { sql } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { buildBranch } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { NOT_PERSONAL, PERSONAL_DATA_FIELDS } from "./data-map";

const LOOKS_PERSONAL =
  "(phone|email|address|^line$|^area$|^lat$|^lng$|nid|^tin$|birth|bank|account_no|mfs|^name$|contact_name|guardian|patient|comment|payer)";

describe("personal-data map (CUS-11, D-243)", () => {
  it("names columns that exist and permissions that exist", async () => {
    const result = await db.execute<{ key: string }>(
      sql`select table_name || '.' || column_name as key from information_schema.columns where table_schema = 'public'`,
    );
    const columns = new Set(result.rows.map((row) => row.key));
    expect(
      PERSONAL_DATA_FIELDS.map((field) => `${field.table}.${field.column}`).filter(
        (key) => !columns.has(key),
      ),
    ).toEqual([]);
    const permissions = new Set<string>(PERMISSIONS);
    expect(
      PERSONAL_DATA_FIELDS.flatMap((field) => field.readPermission ?? []).filter(
        (key) => !permissions.has(key),
      ),
    ).toEqual([]);
    expect(
      PERSONAL_DATA_FIELDS.filter((field) => field.onErase === "keep" && !field.keepReason),
    ).toEqual([]);
  });

  it("covers every personal-looking column of the customer tables", async () => {
    const result = await db.execute<{ key: string }>(sql`
      select c.table_name || '.' || c.column_name as key
      from information_schema.columns c
      where c.table_schema = 'public'
        and c.column_name ~ ${LOOKS_PERSONAL}
        and c.table_name !~ '_p[0-9]{6}$|_default$'
        and (c.table_name = 'customers' or c.table_name in (
          select table_name from information_schema.columns
          where table_schema = 'public' and column_name = 'customer_id'))`);
    const mapped = new Set(PERSONAL_DATA_FIELDS.map((field) => `${field.table}.${field.column}`));
    expect(
      result.rows.map((row) => row.key).filter((key) => !mapped.has(key) && !(key in NOT_PERSONAL)),
    ).toEqual([]);
  });

  it("is served to privacy viewers", async () => {
    const branch = await buildBranch(db);
    const owner = await actor({ roles: ["owner"] }, branch.id);
    const res = await request(createApp()).get("/api/v1/privacy/data-map").set(owner.headers);
    expect(res.status).toBe(200);
    expect(
      res.body.data.find((field: { column: string }) => field.column === "phone"),
    ).toBeTruthy();
  });
});
