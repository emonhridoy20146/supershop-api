import { maskPhone } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { sealLegacyColumns } from "../../db/seal-legacy";
import { customerAddresses, customers } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildBranch, uniquePhone } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import { personalValues } from "../privacy/requests.repository";
import { openAddress, openCustomer, phoneHash, phoneSearchOf } from "./sealed";

const app = createApp();
const URL = "/api/v1/customers";

async function scene() {
  const branch = await buildBranch(db);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const manager = await actor({ roles: ["manager"], branchIds: [branch.id] }, branch.id);
  return { branch, owner, manager };
}

async function register(headers: Record<string, string>, phone: string, area: string) {
  const id = newId();
  const res = await request(app)
    .post(URL)
    .set(headers)
    .send({
      id,
      name: `Sealed ${id.slice(-6)}`,
      phone,
      addresses: [
        {
          id: newId(),
          label: "Home",
          line: "House 7, Road 2, Sealed Lane",
          area,
          lat: 23.810331,
          lng: 90.412521,
          isDefault: true,
        },
      ],
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return id;
}

describe("sealed customer data (CUS-12, D-244)", () => {
  it("keeps the number and address sealed at rest and still finds and shows them", async () => {
    const { manager } = await scene();
    const phone = uniquePhone();
    const id = await register(manager.headers, phone, "Sealed Bazar");

    const [row] = await db.select().from(customers).where(eq(customers.id, id));
    expect(row).toMatchObject({ legacyPhone: null, phoneHash: phoneHash(phone) });
    expect(row?.phoneEnc).not.toContain(phone);
    expect(row?.phoneTail).not.toContain(phone.slice(-4));
    const [address] = await db
      .select()
      .from(customerAddresses)
      .where(eq(customerAddresses.customerId, id));
    expect(address).toMatchObject({ legacyLine: null, legacyArea: null, legacyLat: null });
    expect(address?.lineEnc).not.toContain("Sealed Lane");
    expect(address?.areaEnc).not.toContain("Sealed Bazar");
    expect(address && openAddress(address)).toMatchObject({
      line: "House 7, Road 2, Sealed Lane",
      area: "Sealed Bazar",
      lat: "23.810331",
      lng: "90.412521",
    });

    const shown = await request(app).get(`${URL}/${id}`).set(manager.headers);
    expect(shown.body.data).toMatchObject({ phone });
    expect(shown.body.data.addresses[0]).toMatchObject({
      line: "House 7, Road 2, Sealed Lane",
      area: "Sealed Bazar",
      lat: 23.810331,
    });
    const lookup = await request(app).get(`${URL}/lookup?phone=${phone}`).set(manager.headers);
    expect(lookup.body.data).toMatchObject({ id });

    const search = async (q: string) =>
      (
        await request(app)
          .get(`${URL}?q=${encodeURIComponent(q)}`)
          .set(manager.headers)
      ).body.data as { id: string }[];
    // The whole number (any written form), or its last digits.
    expect((await search(`+88${phone}`)).map((c) => c.id)).toEqual([id]);
    expect((await search(phone.slice(-6))).map((c) => c.id)).toContain(id);
    expect((await search(phone.slice(-4))).map((c) => c.id)).toContain(id);
    // Digits from the middle of a number do not reach a sealed number.
    expect((await search(phone.slice(2, 8))).map((c) => c.id)).not.toContain(id);
  });

  it("tells whole numbers, number ends and other text apart", () => {
    expect(phoneSearchOf("01712-345678")).toMatchObject({ kind: "whole" });
    expect(phoneSearchOf("345678")).toMatchObject({ kind: "tail", digits: "345678" });
    expect(phoneSearchOf("123")).toBeNull();
    expect(phoneSearchOf("Rahim 5678")).toBeNull();
  });

  it("hands the customer their own data opened, without the search indexes", async () => {
    const { manager } = await scene();
    const phone = uniquePhone();
    const id = await register(manager.headers, phone, "Export Para");
    const values = await personalValues(db, id);
    const byLabel = new Map(values.map((value) => [value.label, value.value]));
    expect(byLabel.get("Mobile number")).toBe(phone);
    expect(byLabel.get("Address")).toBe("House 7, Road 2, Sealed Lane");
    expect(byLabel.get("Area")).toBe("Export Para");
    expect(byLabel.get("Map position")).toBe("23.810331,90.412521");
    expect(values.some((value) => value.label.includes("search index"))).toBe(false);
  });

  it("writes the master data export opened, numbers masked unless asked in full", async () => {
    const { owner, manager } = await scene();
    const phone = uniquePhone();
    await register(manager.headers, phone, "Export Hat");
    const masked = await request(app)
      .get("/api/v1/data-exports/master?tables=customers&format=csv")
      .set(owner.headers);
    expect(masked.status, masked.text).toBe(200);
    expect(masked.text).not.toContain(phone);
    expect(masked.text).toContain(phone.slice(-4));
    expect(masked.text).not.toContain("phone_hash");
    expect(masked.text).not.toContain("phone_tail");
    const addresses = await request(app)
      .get("/api/v1/data-exports/master?tables=customer_addresses&format=csv")
      .set(owner.headers);
    expect(addresses.text).toContain("Export Hat");
    expect(addresses.text.split("\n")[0]).toContain("location");
    expect(addresses.text.split("\n")[0]).not.toContain("area_hash");
    const full = await request(app)
      .get("/api/v1/data-exports/master?tables=customers&format=csv&personal=full")
      .set(owner.headers);
    expect(full.text).toContain(phone);
    expect(full.text.split("\n")[0]).toContain("phone");
  });

  it("seals plain values left from before migration 0175", async () => {
    const id = newId();
    const phone = uniquePhone();
    await db.insert(customers).values({
      id,
      code: `C${id.slice(-7).toUpperCase()}`,
      name: "Plain before",
      legacyPhone: phone,
    });
    const addressId = newId();
    await db.insert(customerAddresses).values({
      id: addressId,
      customerId: id,
      label: "Home",
      legacyLine: "Old Road 1",
      legacyArea: "Old Town",
      legacyLat: "23.700000",
      legacyLng: "90.400000",
    });
    // Before sealing, a read falls back to the plain value.
    const [plain] = await db.select().from(customers).where(eq(customers.id, id));
    expect(plain && openCustomer(plain).phone).toBe(phone);

    await db.transaction((tx) => sealLegacyColumns(tx));

    const [row] = await db.select().from(customers).where(eq(customers.id, id));
    expect(row).toMatchObject({ legacyPhone: null, phoneHash: phoneHash(phone) });
    expect(row && openCustomer(row).phone).toBe(phone);
    const [address] = await db
      .select()
      .from(customerAddresses)
      .where(eq(customerAddresses.id, addressId));
    expect(address).toMatchObject({
      legacyLine: null,
      legacyArea: null,
      legacyLat: null,
      legacyLng: null,
    });
    expect(address && openAddress(address)).toMatchObject({
      line: "Old Road 1",
      area: "Old Town",
      lat: "23.700000",
      lng: "90.400000",
    });
    expect(maskPhone(phone)).not.toBe(phone);
  });
});
