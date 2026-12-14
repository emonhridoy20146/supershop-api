import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { db } from "../../db/client";
import { auditLog, variants } from "../../db/schema";
import { newId } from "../../lib/ids";
import { buildProduct, buildSession, buildUser } from "../../test/builders";
import { cookieHeaders } from "../../test/http";
import { applyDue } from "./price-changes.service";
import { systemContext } from "../../lib/request-context";
import { requireSecondPerson } from "../../test/owner-self-approval";

const app = createApp();
const HOUR_MS = 60 * 60 * 1000;

async function actor(options: Parameters<typeof buildUser>[1] = {}) {
  const built = await buildUser(db, options);
  const { token } = await buildSession(db, built.user.id);
  return { ...built, token, headers: cookieHeaders(token) };
}

async function basePrice(variantId: string): Promise<number | undefined> {
  const [row] = await db.select().from(variants).where(eq(variants.id, variantId));
  return row?.pricePaisa;
}

function post(headers: Record<string, string>, path: string, body: Record<string, unknown> = {}) {
  return request(app).post(`/api/v1/price-changes${path}`).set(headers).send(body);
}

describe("price change maker-checker (AUTH-16, D-188)", () => {
  it("holds a change until a second person approves it; the maker never approves", async () => {
    const maker = await actor({ roles: ["manager"] });
    const checker = await actor({ roles: ["owner"] });
    const cashier = await actor({ roles: ["cashier"] });
    // D-272/D-273: with both exemptions off, every maker needs a second person.
    await requireSecondPerson(checker.headers);
    const { variant } = await buildProduct(db, {
      variant: { mrpPaisa: 12_000, pricePaisa: 10_000 },
    });

    const id = newId();
    const requested = await post(maker.headers, "", {
      id,
      variantId: variant.id,
      newPricePaisa: 11_000,
      reason: "Supplier increase",
    });
    expect(requested.status).toBe(201);
    expect(requested.body.data).toMatchObject({
      id,
      status: "pending_approval",
      newPricePaisa: 11_000,
      approvedBy: null,
    });
    // Nothing changes until it is approved, and the due-job leaves it alone.
    await applyDue(systemContext("test-run"), new Date(Date.now() + HOUR_MS));
    expect(await basePrice(variant.id)).toBe(10_000);

    const own = await post(maker.headers, `/${id}/approve`);
    expect(own.status).toBe(422);
    expect(own.body.error.details.rule).toBe("MAKER_CHECKER");
    const unallowed = await post(cashier.headers, `/${id}/approve`);
    expect(unallowed.status).toBe(403);

    const approved = await post(checker.headers, `/${id}/approve`);
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({
      status: "applied",
      oldPricePaisa: 10_000,
      approvedBy: { id: checker.user.id },
    });
    expect(await basePrice(variant.id)).toBe(11_000);

    const again = await post(checker.headers, `/${id}/approve`);
    expect(again.status).toBe(409);

    const actions = await db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(actions.map((row) => row.action)).toEqual(
      expect.arrayContaining(["price.change_requested", "price.change_approved", "price.changed"]),
    );
  });

  it("keeps a future change scheduled after approval, and lets a checker reject one", async () => {
    const maker = await actor({ roles: ["manager"] });
    const checker = await actor({ roles: ["owner"] });
    const { variant } = await buildProduct(db, {
      variant: { mrpPaisa: 12_000, pricePaisa: 10_000 },
    });

    const later = newId();
    const effectiveAt = new Date(Date.now() + 2 * HOUR_MS).toISOString();
    await post(maker.headers, "", {
      id: later,
      variantId: variant.id,
      newPricePaisa: 9_500,
      effectiveAt,
    }).expect(201);
    const approved = await post(checker.headers, `/${later}/approve`).expect(200);
    expect(approved.body.data).toMatchObject({ status: "scheduled", effectiveAt });
    expect(await basePrice(variant.id)).toBe(10_000);
    await applyDue(systemContext("test-run"), new Date(Date.now() + 3 * HOUR_MS));
    expect(await basePrice(variant.id)).toBe(9_500);

    const turnedDown = newId();
    await post(maker.headers, "", {
      id: turnedDown,
      variantId: variant.id,
      newPricePaisa: 8_000,
    }).expect(201);
    const ownReject = await post(maker.headers, `/${turnedDown}/reject`, { reason: "Typo" });
    expect(ownReject.status).toBe(422);
    const noReason = await post(checker.headers, `/${turnedDown}/reject`, {});
    expect(noReason.status).toBe(400);
    const rejected = await post(checker.headers, `/${turnedDown}/reject`, {
      reason: "Below the agreed margin",
    }).expect(200);
    expect(rejected.body.data).toMatchObject({
      status: "rejected",
      rejectedBy: { id: checker.user.id },
      rejectReason: "Below the agreed margin",
    });
    expect(await basePrice(variant.id)).toBe(9_500);
    // A rejected change can be neither approved nor cancelled.
    await post(checker.headers, `/${turnedDown}/approve`).expect(409);

    // The maker can still withdraw a request of their own while it waits.
    const withdrawn = newId();
    await post(maker.headers, "", {
      id: withdrawn,
      variantId: variant.id,
      newPricePaisa: 9_000,
    }).expect(201);
    const cancelled = await post(maker.headers, `/${withdrawn}/cancel`).expect(200);
    expect(cancelled.body.data.status).toBe("cancelled");
  });
});
