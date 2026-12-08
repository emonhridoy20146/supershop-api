import { addBusinessDays, businessDateOf, type SystemAccountKey } from "@supershop/shared";
import { sql } from "drizzle-orm";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { newId } from "../../lib/ids";
import { systemContext } from "../../lib/request-context";
import { buildBranch, systemRole } from "../../test/builders";
import * as posting from "../accounting/posting.service";
import { app, crmScene } from "../crm/test-support";
import { actor } from "../inventory/doc-test-helpers";
import type { Headers } from "../purchasing/test-support";
import { devOutbox } from "../sms/provider";
import { testMobile } from "../supplier-portal/test-helpers";
import { asInvestor } from "./investor-portal.service";

const NEW_PASSWORD = "Shop-share-2026-ok!";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

async function margin(
  branchId: string,
  businessDate: string,
  lines: readonly { account: SystemAccountKey; debitPaisa?: number; creditPaisa?: number }[],
) {
  await db.transaction((tx) =>
    posting.post(tx, systemContext("test"), {
      sourceType: "test_margin",
      sourceId: newId(),
      businessDate,
      branchId,
      memo: "Store margin (test)",
      lines: lines.map((line) =>
        line.debitPaisa === undefined
          ? { account: line.account, creditPaisa: line.creditPaisa ?? 0 }
          : { account: line.account, debitPaisa: line.debitPaisa },
      ),
    }),
  );
}

const sale = (amount: number, cost: number) =>
  [
    { account: "accounts_receivable", debitPaisa: amount },
    { account: "sales", creditPaisa: amount },
    { account: "cogs", debitPaisa: cost },
    { account: "inventory", creditPaisa: cost },
  ] as const;

/** The two-step investor sign-in: password, then the code sent by SMS. */
async function investorLogin(identifier: string, password: string, phone: string) {
  const first = await request(app)
    .post("/api/v1/auth/login")
    .send({ identifier, password, audience: "investor" });
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect(first.body.data).toMatchObject({ twoStep: true });
  const message = [...devOutbox()].reverse().find((sent) => sent.to === phone);
  // The six-digit code in the SMS: "123456" matches, "12345" does not. https://regex101.com/?regex=%5Cb(%5Cd%7B6%7D)%5Cb&testString=Code%20123456
  const code = message?.text.match(/\b(\d{6})\b/)?.[1];
  if (!code) throw new Error("no sign-in code sent");
  const wrongPortal = await request(app)
    .post("/api/v1/auth/login/verify")
    .send({ identifier, code, audience: "supplier" });
  expect(wrongPortal.status).toBe(401);
  return request(app)
    .post("/api/v1/auth/login/verify")
    .send({ identifier, code, audience: "investor" });
}

beforeAll(async () => {
  await Promise.all(
    (["cashier", "accountant", "investor"] as const).map((key) => systemRole(db, key)),
  );
});

describe("investor portal (FRN-05)", () => {
  it("shows an investor only their own stores, settlements and account", async () => {
    const world = await crmScene();
    const owner = world.owner.headers;
    const branchId = world.branch.id;
    const accountant = await actor({ roles: ["accountant"], branchIds: [branchId] }, branchId);
    const otherBranch = await buildBranch(db);
    const tag = newId().slice(-6).toUpperCase();
    const today = businessDateOf(new Date());
    const day = (offset: number) => addBusinessDays(today, offset);

    const investor = async (code: string, branch: string) => {
      const id = newId();
      await post(owner, "/investors", {
        id,
        code,
        name: `Investor ${code}`,
        phone: "01711000002",
      }).expect(201);
      const storeId = newId();
      await post(owner, "/investor-stores", {
        id: storeId,
        investorId: id,
        branchId: branch,
        startsOn: day(-10),
        investedPaisa: 100_000_000,
        profitShareBp: 5000,
        agreementRef: `AGR-${code}`,
      }).expect(201);
      return { id, storeId };
    };
    const mine = await investor(`A-${tag}`, branchId);
    const theirs = await investor(`B-${tag}`, otherBranch.id);
    await margin(branchId, day(-12), sale(900_000, 100_000)); // before the agreement
    await margin(branchId, day(-5), sale(800_000, 500_000));
    await margin(otherBranch.id, day(-5), sale(400_000, 100_000));

    // Staff give the investor a sign-in (investor.portal.manage: not the accountant's).
    const phone = testMobile();
    const user = { name: `Investor login ${tag}`, phone };
    expect((await post(accountant.headers, `/investors/${mine.id}/users`, user)).status).toBe(403);
    const created = await post(owner, `/investors/${mine.id}/users`, user);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const users = await get(owner, `/investors/${mine.id}/users`);
    expect(users.body.data).toEqual([expect.objectContaining({ phone, isActive: true })]);
    const login = await investorLogin(phone, created.body.data.temporaryPassword, phone);
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    expect(login.body.data.user.type).toBe("investor");
    expect(login.body.data.permissions).toEqual(["investor_portal.access"]);
    const headers = {
      Cookie: String(login.headers["set-cookie"]).split(";")[0] ?? "",
      Origin: "http://localhost:3000",
    };
    await post(headers, "/auth/password", {
      currentPassword: created.body.data.temporaryPassword,
      newPassword: NEW_PASSWORD,
    }).expect(200);

    // The portal: own investor and store only; staff screens stay closed.
    const home = await get(headers, "/investor-portal");
    expect(home.status, JSON.stringify(home.body)).toBe(200);
    expect(home.body.data.investor.id).toBe(mine.id);
    expect(home.body.data.stores.map((store: { id: string }) => store.id)).toEqual([mine.storeId]);
    expect((await get(headers, `/investor-portal/stores/${theirs.storeId}`)).status).toBe(404);
    expect((await get(headers, "/investors")).status).toBe(403);
    expect((await get(owner, "/investor-portal")).status).toBe(403);
    const pnl = await get(
      headers,
      `/investor-portal/stores/${mine.storeId}/pnl?from=${day(-15)}&to=${day(-1)}`,
    );
    expect(pnl.status, JSON.stringify(pnl.body)).toBe(200);
    expect(pnl.body.data.totals).toMatchObject({ grossProfitPaisa: 300_000 });

    // A draft is the business's own paper; an approved settlement shows.
    const settlementId = newId();
    await post(owner, "/investor-settlements", {
      id: settlementId,
      investorStoreId: mine.storeId,
      periodTo: day(-1),
    }).expect(201);
    expect((await get(headers, "/investor-portal/settlements")).body.meta.total).toBe(0);
    expect((await get(headers, `/investor-portal/settlements/${settlementId}`)).status).toBe(404);
    await post(accountant.headers, `/investor-settlements/${settlementId}/approve`).expect(200);
    const listed = await get(headers, "/investor-portal/settlements");
    expect(listed.body.data).toEqual([
      expect.objectContaining({ id: settlementId, status: "approved", sharePaisa: 150_000 }),
    ]);
    const pdf = await get(headers, `/investor-portal/settlements/${settlementId}/statement.pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");
    const account = await get(headers, "/investor-portal/ledger");
    expect(account.body.data).toMatchObject({ closingPaisa: 150_000 });
    expect((await get(headers, "/investor-portal/charges")).body.meta.total).toBe(0);

    // Row-level security holds even for a query with no investor filter.
    const seen = await asInvestor(mine.id, async (tx) => {
      const count = async (query: ReturnType<typeof sql>) =>
        Number(((await tx.execute(query)).rows[0] as { n: string | number }).n);
      return {
        investors: await count(sql`select count(*) as n from investors`),
        stores: await count(sql`select count(*) as n from investor_stores`),
        otherBranch: await count(
          sql`select count(*) as n from journal_lines where branch_id = ${otherBranch.id}::uuid`,
        ),
        beforeAgreement: await count(
          sql`select count(*) as n from journal_lines where branch_id = ${branchId}::uuid
            and business_date < ${day(-10)}::date`,
        ),
        receivables: await count(
          sql`select count(*) as n from journal_lines l join accounts a on a.id = l.account_id
            where a.system_key = 'accounts_receivable'`,
        ),
      };
    });
    expect(seen).toEqual({
      investors: 1,
      stores: 1,
      otherBranch: 0,
      beforeAgreement: 0,
      receivables: 0,
    });
    await expect(
      asInvestor(mine.id, (tx) => tx.execute(sql`select password_hash from users limit 1`)),
    ).rejects.toThrow();

    // A deactivated sign-in loses its session.
    await post(owner, `/investors/${mine.id}/users/${created.body.data.user.id}/deactivate`, {
      reason: "Investor sold out",
    }).expect(200);
    expect((await get(headers, "/investor-portal")).status).toBe(401);
  });
});
