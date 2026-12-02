import { businessDateOf } from "@supershop/shared";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { accounts } from "../../db/schema";
import { newId } from "../../lib/ids";
import { app, scene, staff, type Headers } from "../purchasing/test-support";

const post = (headers: Headers, path: string, body: object = {}) =>
  request(app).post(`/api/v1${path}`).set(headers).send(body);
const get = (headers: Headers, path: string) => request(app).get(`/api/v1${path}`).set(headers);

function upload(headers: Headers, cashAccountId: string, csv: string, fields: object = {}) {
  let req = request(app)
    .post("/api/v1/bank-statements")
    .set(headers)
    .field("cashAccountId", cashAccountId);
  for (const [key, value] of Object.entries(fields)) req = req.field(key, String(value));
  return req.attach("file", Buffer.from(csv, "utf8"), {
    filename: "statement.csv",
    contentType: "text/csv",
  });
}

/** A bank account opened with ৳50,000 today, a ৳12,000 loan in and a ৳1,000 fridge paid out. */
async function world() {
  const { owner, branch } = await scene();
  const headers = { ...owner.headers, "x-branch-id": branch.id };
  const bankId = newId();
  const created = await post(headers, "/cash-accounts", {
    id: bankId,
    type: "bank",
    name: "Sonali current",
    branchId: branch.id,
    bankName: "Sonali Bank",
    accountNo: "0123456789",
    openingBalancePaisa: 5_000_000,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const today = businessDateOf(new Date());
  expect(
    (
      await post(headers, "/loans", {
        id: newId(),
        code: `LN-${bankId.slice(-6)}`,
        type: "bank_loan",
        lender: "Sonali Bank",
        branchId: branch.id,
        principalPaisa: 1_200_000,
        rateBp: 900,
        startOn: today,
        termMonths: 12,
        cashAccountId: bankId,
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await post(headers, "/fixed-assets", {
        id: newId(),
        code: `FA-${bankId.slice(-6)}`,
        name: "Fridge cheque 004512",
        category: "Equipment",
        branchId: branch.id,
        acquiredOn: today,
        costPaisa: 100_000,
        method: "straight_line",
        lifeMonths: 60,
        funding: { source: "cash", cashAccountId: bankId },
      })
    ).status,
  ).toBe(201);
  const [y, m, d] = today.split("-");
  return { owner, branch, headers, bankId, today, printed: `${d}/${m}/${y}` };
}

describe("bank statements and reconciliation (FIN-03)", () => {
  it("imports a statement, matches it, books the charges and reconciles", async () => {
    const { branch, headers, bankId, printed } = await world();
    const csv = [
      "Date,Particulars,Cheque No,Debit,Credit,Balance",
      `${printed},Loan disbursement,,,"12,000.00","62,000.00"`,
      `${printed},Cheque paid,004512,"1,000.00",,"61,000.00"`,
      `${printed},SMS and service charges,,57.50,,"60,942.50"`,
    ].join("\n");

    const bad = await upload(headers, bankId, csv.replace('"61,000.00"', '"61,000.01"'));
    expect(bad.body.error.details).toMatchObject({ rule: "BANK_STATEMENT_UNBALANCED", line: 2 });
    const unreadable = await upload(headers, bankId, "Date,Particulars,Amount\n31/02/2026,X,5");
    expect(unreadable.status).toBe(400);
    expect(unreadable.body.error.details[0]).toMatchObject({ path: "rows.2" });

    const imported = await upload(headers, bankId, csv);
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    const statement = imported.body.data;
    expect(statement).toMatchObject({
      openingPaisa: 5_000_000,
      closingPaisa: 6_094_250,
      counts: { unmatched: 3, matched: 0, ignored: 0 },
      reconciledAt: null,
    });
    expect(statement.lines.map((line: { amountPaisa: number }) => line.amountPaisa)).toEqual([
      1_200_000, -100_000, -5750,
    ]);
    expect((await upload(headers, bankId, csv)).body.error.details.rule).toBe(
      "BANK_STATEMENT_OVERLAP",
    );

    // The loan and the fridge are in the books; the charges are not.
    const auto = await post(headers, `/bank-statements/${statement.id}/auto-match`, {});
    expect(auto.status, JSON.stringify(auto.body)).toBe(200);
    expect(auto.body.data.matched).toBe(2);
    const [loanLine, chequeLine, chargesLine] = auto.body.data.statement.lines;
    expect(loanLine.match).toMatchObject({ sourceType: "loan", amountPaisa: 1_200_000 });
    expect(chequeLine.match).toMatchObject({ sourceType: "fixed_asset", amountPaisa: -100_000 });
    expect(chargesLine.status).toBe("unmatched");

    const early = await post(headers, `/bank-statements/${statement.id}/reconcile`);
    expect(early.body.error.details).toMatchObject({ rule: "BANK_NOT_RECONCILED", unmatched: 1 });
    const before = await get(headers, `/bank-statements/${statement.id}/reconciliation`);
    expect(before.body.data).toMatchObject({
      bookBalancePaisa: 6_100_000,
      statementClosingPaisa: 6_094_250,
      outstandingPaisa: 0,
      unmatchedPaisa: -5750,
      startDifferencePaisa: 0,
      differencePaisa: 0,
    });

    // A wrong manual match is refused; the charges are booked and matched instead.
    const wrong = await post(
      headers,
      `/bank-statements/${statement.id}/lines/${chargesLine.id}/match`,
      { journalLineId: loanLine.match.journalLineId },
    );
    expect(wrong.body.error.details.rule).toBe("BANK_MATCH_INVALID");
    const [expenses] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.systemKey, "general_expenses"));
    const booked = await post(
      headers,
      `/bank-statements/${statement.id}/lines/${chargesLine.id}/post`,
      { accountId: expenses?.id, memo: "Bank charges" },
    );
    expect(booked.status, JSON.stringify(booked.body)).toBe(200);
    expect(booked.body.data.counts).toEqual({ unmatched: 0, matched: 3, ignored: 0 });
    const after = await get(headers, `/bank-statements/${statement.id}/reconciliation`);
    expect(after.body.data).toMatchObject({
      bookBalancePaisa: 6_094_250,
      unmatchedPaisa: 0,
      differencePaisa: 0,
    });

    // Unmatch and match by hand works too, then the statement is reconciled and fixed.
    const undone = await post(
      headers,
      `/bank-statements/${statement.id}/lines/${chequeLine.id}/unmatch`,
    );
    expect(undone.body.data.counts.unmatched).toBe(1);
    const offered = await get(
      headers,
      `/bank-statements/${statement.id}/lines/${chequeLine.id}/candidates`,
    );
    expect(offered.body.data.map((row: { journalLineId: string }) => row.journalLineId)).toEqual([
      chequeLine.match.journalLineId,
    ]);
    await post(headers, `/bank-statements/${statement.id}/lines/${chequeLine.id}/match`, {
      journalLineId: chequeLine.match.journalLineId,
    }).expect(200);
    const done = await post(headers, `/bank-statements/${statement.id}/reconcile`);
    expect(done.status).toBe(200);
    expect(done.body.data.reconciledAt).not.toBeNull();
    const locked = await post(
      headers,
      `/bank-statements/${statement.id}/lines/${chequeLine.id}/unmatch`,
    );
    expect(locked.body.error.details.rule).toBe("BANK_STATEMENT_LOCKED");
    const listed = await get(headers, `/bank-statements?cashAccountId=${bankId}&reconciled=yes`);
    expect(listed.body.meta.total).toBe(1);

    const cashier = await staff(branch.id, ["cash_account.view"]);
    expect((await get(cashier.headers, "/bank-statements")).status).toBe(403);
  });

  it("takes balances from the form when the file has none, and can ignore a line", async () => {
    const { headers, bankId, printed } = await world();
    const csv = ["Value Date,Narration,Amount", `${printed},Interest credited,"(0.00)"`].join("\n");
    expect((await upload(headers, bankId, csv)).status).toBe(400);
    const plain = ["Value Date,Narration,Amount", `${printed},Interest credited,25.00 Cr`].join(
      "\n",
    );
    const missing = await upload(headers, bankId, plain);
    expect(missing.body.error.details[0].path).toBe("openingPaisa");
    const wrong = await upload(headers, bankId, plain, {
      openingPaisa: 6_000_000,
      closingPaisa: 6_000_000,
    });
    expect(wrong.body.error.details.rule).toBe("BANK_STATEMENT_UNBALANCED");
    const ok = await upload(headers, bankId, plain, {
      openingPaisa: 6_000_000,
      closingPaisa: 6_002_500,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const line = ok.body.data.lines[0];
    const ignored = await post(
      headers,
      `/bank-statements/${ok.body.data.id}/lines/${line.id}/ignore`,
      { reason: "Booked with next month's interest" },
    );
    expect(ignored.body.data.counts).toEqual({ unmatched: 0, matched: 0, ignored: 1 });
  });
});
