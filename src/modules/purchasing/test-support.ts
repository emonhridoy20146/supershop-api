/** Helpers shared by the purchasing test files. */
import { inflateSync } from "node:zlib";
import type { Permission } from "@supershop/shared";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { expect } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { locations, supplierBalances, variantCosts } from "../../db/schema";
import { newId } from "../../lib/ids";
import {
  buildBranch,
  buildBusiness,
  buildRole,
  buildSession,
  buildSupplier,
  buildUser,
} from "../../test/builders";
import { cookieHeaders } from "../../test/http";

export const app = createApp();

export type Headers = Record<string, string>;

export async function actor(options: Parameters<typeof buildUser>[1], branchId?: string) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, headers: cookieHeaders(token, branchId) };
}

/** A staff user of one branch with exactly these permissions. */
export async function staff(branchId: string, permissions: readonly Permission[]) {
  const role = await buildRole(db, { permissions });
  return actor({ roles: [role], branchIds: [branchId] }, branchId);
}

export const PURCHASING_PERMISSIONS: readonly Permission[] = [
  "supplier.view",
  "po.view",
  "po.create",
  "po.approve",
  "po.cancel",
  "po.share",
  "grn.view",
  "grn.create",
  "grn.post",
  "purchase_return.view",
  "purchase_return.create",
  "purchase_return.post",
];

/** A branch with two owners (creator and approver), a supplier and its locations. */
export async function scene() {
  await buildBusiness(db, {
    name: "Test Shop",
    address: "Main Road, Madhupur",
    bin: "123456789",
  });
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const approver = await actor({ roles: ["owner"] }, branch.id);
  const supplier = await buildSupplier(db);
  const rows = await db.select().from(locations).where(eq(locations.branchId, branch.id));
  const location = (code: string) => rows.find((row) => row.code === code)?.id ?? "";
  return { branch, owner, approver, supplier, location };
}

export function openingStock(headers: Headers, lines: object[]) {
  return request(app).post("/api/v1/stock/opening").set(headers).send({ id: newId(), lines });
}

export const api = {
  createOrder: (headers: Headers, body: object) =>
    request(app).post("/api/v1/purchase-orders").set(headers).send(body),
  approveOrder: (headers: Headers, id: string) =>
    request(app).post(`/api/v1/purchase-orders/${id}/approve`).set(headers).send({}),
  getOrder: (headers: Headers, id: string) =>
    request(app).get(`/api/v1/purchase-orders/${id}`).set(headers),
  createReceipt: (headers: Headers, body: object) =>
    request(app).post("/api/v1/goods-receipts").set(headers).send(body),
  postReceipt: (headers: Headers, id: string, acknowledgeWarnings = false) =>
    request(app)
      .post(`/api/v1/goods-receipts/${id}/post`)
      .set(headers)
      .send({ acknowledgeWarnings }),
  getReceipt: (headers: Headers, id: string) =>
    request(app).get(`/api/v1/goods-receipts/${id}`).set(headers),
  createReturn: (headers: Headers, body: object) =>
    request(app).post("/api/v1/purchase-returns").set(headers).send(body),
  postReturn: (headers: Headers, id: string) =>
    request(app).post(`/api/v1/purchase-returns/${id}/post`).set(headers).send({}),
};

/** docs/03-database.md §3.1: every cached level equals the sum of its movements. */
export async function expectLevelsMatchMovements(variantId: string): Promise<number> {
  const levels = await db.execute<{ location_id: string; batch_id: string | null; qty: string }>(
    sql`select location_id, batch_id, qty_milli::text as qty from stock_levels
        where variant_id = ${variantId} and qty_milli <> 0`,
  );
  const sums = await db.execute<{ location_id: string; batch_id: string | null; qty: string }>(
    sql`select location_id, batch_id, sum(qty_milli)::text as qty from stock_movements
        where variant_id = ${variantId} group by location_id, batch_id having sum(qty_milli) <> 0`,
  );
  const key = (row: { location_id: string; batch_id: string | null }) =>
    `${row.location_id}:${row.batch_id ?? "-"}`;
  const fromLevels = Object.fromEntries(levels.rows.map((row) => [key(row), Number(row.qty)]));
  const fromMovements = Object.fromEntries(sums.rows.map((row) => [key(row), Number(row.qty)]));
  expect(fromLevels).toEqual(fromMovements);
  const onHand = Object.values(fromLevels).reduce((sum, qty) => sum + qty, 0);
  const [cost] = await db.select().from(variantCosts).where(eq(variantCosts.variantId, variantId));
  expect(cost?.onHandMilli ?? 0).toBe(onHand);
  return onHand;
}

export async function costOf(variantId: string, branchId: string) {
  const rows = await db.select().from(variantCosts).where(eq(variantCosts.variantId, variantId));
  return rows.find((row) => row.branchId === branchId);
}

export async function supplierBalance(supplierId: string): Promise<number> {
  const [row] = await db
    .select()
    .from(supplierBalances)
    .where(eq(supplierBalances.supplierId, supplierId));
  return row?.balancePaisa ?? 0;
}

export async function count(table: string, column: string, value: string): Promise<number> {
  const result = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from ${sql.identifier(table)} where ${sql.identifier(column)} = ${value}`,
  );
  return result.rows[0]?.n ?? 0;
}

// ---------------------------------------------------------------------------------------------
// Reading a PDF made by pdfkit: enough of the format to get the text back out.

interface PdfObject {
  readonly dictionary: string;
  readonly stream: Buffer | null;
}

function pdfObjects(pdf: Buffer): Map<number, PdfObject> {
  const raw = pdf.toString("latin1");
  const objects = new Map<number, PdfObject>();
  for (const match of raw.matchAll(/(\d+) 0 obj\r?\n([\s\S]*?)\r?\nendobj/g)) {
    const body = match[2] ?? "";
    const at = body.indexOf("stream\n");
    if (at === -1) {
      objects.set(Number(match[1]), { dictionary: body, stream: null });
      continue;
    }
    const dictionary = body.slice(0, at);
    const end = body.lastIndexOf("endstream");
    const bytes = Buffer.from(body.slice(at + "stream\n".length, end).replace(/\n$/, ""), "latin1");
    objects.set(Number(match[1]), {
      dictionary,
      stream: dictionary.includes("/FlateDecode") ? inflateSync(bytes) : bytes,
    });
  }
  return objects;
}

function utf16(hex: string): string {
  let text = "";
  for (let at = 0; at + 4 <= hex.length; at += 4) {
    text += String.fromCharCode(parseInt(hex.slice(at, at + 4), 16));
  }
  return text;
}

/** Glyph id → text, from a font's ToUnicode map. */
function glyphMap(cmap: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const range of (block[1] ?? "").matchAll(/<([0-9a-f]+)>\s*<[0-9a-f]+>\s*\[([^\]]*)\]/gi)) {
      let glyph = parseInt(range[1] ?? "0", 16);
      for (const entry of (range[2] ?? "").matchAll(/<([0-9a-f]+)>/gi)) {
        map.set(glyph, utf16(entry[1] ?? ""));
        glyph += 1;
      }
    }
  }
  return map;
}

/** The names of the fonts embedded in a PDF (subset prefixes removed). */
export function pdfFonts(pdf: Buffer): string[] {
  const names = new Set<string>();
  for (const match of pdf.toString("latin1").matchAll(/\/FontName \/(?:[A-Z]{6}\+)?([^\s/]+)/g)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names].sort();
}

/** Every piece of text drawn in the PDF, one line per text block. */
export function pdfText(pdf: Buffer): string {
  const objects = pdfObjects(pdf);
  const fontObjects = new Map<string, number>();
  for (const { dictionary } of objects.values()) {
    for (const match of dictionary.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
      if (match[1]) fontObjects.set(match[1], Number(match[2]));
    }
  }
  const maps = new Map<string, Map<number, string>>();
  for (const [name, objectId] of fontObjects) {
    const toUnicode = /\/ToUnicode (\d+) 0 R/.exec(objects.get(objectId)?.dictionary ?? "");
    const cmap = toUnicode ? objects.get(Number(toUnicode[1]))?.stream : null;
    if (cmap) maps.set(name, glyphMap(cmap.toString("latin1")));
  }
  const lines: string[] = [];
  for (const { stream } of objects.values()) {
    const content = stream?.toString("latin1") ?? "";
    if (!content.includes(" Tf")) continue;
    let font: Map<number, string> | undefined;
    for (const token of content.matchAll(/\/(F\d+) [\d.]+ Tf|\[([^\]]*)\] TJ/g)) {
      if (token[1]) {
        font = maps.get(token[1]);
        continue;
      }
      let text = "";
      for (const piece of (token[2] ?? "").matchAll(/<([0-9a-f]+)>/gi)) {
        const hex = piece[1] ?? "";
        for (let at = 0; at + 4 <= hex.length; at += 4) {
          text += font?.get(parseInt(hex.slice(at, at + 4), 16)) ?? "";
        }
      }
      lines.push(text);
    }
  }
  return lines.join("\n");
}
