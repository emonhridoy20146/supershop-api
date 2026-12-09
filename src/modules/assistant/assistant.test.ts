import type {
  BetaMessage,
  BetaMessageParam,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { addBusinessDays, businessDateOf, type Permission } from "@supershop/shared";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../../db/client";
import { auditLog, factSalesDaily, settings } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { buildBranch, buildProduct, buildRole } from "../../test/builders";
import { actor, app, type Headers } from "../purchasing/test-support";
import { useAssistantModelForTests } from "./model";

// A scripted model ---------------------------------------------------------------------------------

type Step = (params: MessageCreateParamsNonStreaming) => {
  content: unknown[];
  stop: BetaMessage["stop_reason"];
};

interface Script {
  readonly calls: MessageCreateParamsNonStreaming[];
}

function message(content: unknown[], stop: BetaMessage["stop_reason"]): BetaMessage {
  const reply = {
    id: `msg_${newId()}`,
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    stop_reason: stop,
    stop_sequence: null,
    stop_details: null,
    container: null,
    context_management: null,
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 0,
    },
  };
  return reply as unknown as BetaMessage;
}

function script(steps: Step[]): Script {
  const calls: MessageCreateParamsNonStreaming[] = [];
  useAssistantModelForTests((params) => {
    // A copy: the service keeps appending to the same arrays.
    calls.push(structuredClone(params));
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (!step) throw new Error("No scripted step");
    const { content, stop } = step(params);
    return Promise.resolve(message(content, stop));
  });
  return { calls };
}

const toolUse =
  (name: string, input: unknown): Step =>
  () => ({
    content: [
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "tool_use", id: `toolu_${newId()}`, name, input },
    ],
    stop: "tool_use",
  });

const answer =
  (text: string): Step =>
  () => ({
    content: [{ type: "text", text, citations: null }],
    stop: "end_turn",
  });

/** The tool results the model was sent in its last call. */
function lastToolResults(call: MessageCreateParamsNonStreaming | undefined) {
  const last = call?.messages.at(-1);
  const content = Array.isArray(last?.content) ? last.content : [];
  return content.flatMap((block) =>
    block.type === "tool_result"
      ? [
          {
            isError: block.is_error === true,
            body: JSON.parse(String(block.content)) as Record<string, unknown>,
          },
        ]
      : [],
  );
}

// Fixtures ----------------------------------------------------------------------------------------

async function enableAt(branchId: string, enabled = true): Promise<void> {
  await db
    .insert(settings)
    .values({ id: newId(), scope: "branch", branchId, key: "assistant.enabled", value: enabled })
    .onConflictDoUpdate({
      target: [settings.scope, settings.branchId, settings.key],
      set: { value: enabled, updatedAt: new Date() },
    });
}

async function person(branchId: string, permissions: readonly Permission[]) {
  const role = await buildRole(db, { permissions });
  return { ...(await actor({ roles: [role], branchIds: [branchId] }, branchId)), role };
}

async function shop() {
  const branch = await buildBranch(db);
  await enableAt(branch.id);
  const owner = await actor({ roles: ["owner"] }, branch.id);
  const keeper = await person(branch.id, ["assistant.use", "sop.manage"]);
  return { branch, owner, keeper };
}

async function sop(headers: Headers, body: Record<string, unknown>, publish = true) {
  const made = await request(app).post("/api/v1/sops").set(headers).send(body);
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  if (!publish) return made.body.data as { id: string; version: number };
  const published = await request(app)
    .post(`/api/v1/sops/${made.body.data.id as string}/publish`)
    .set(headers)
    .send({});
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  return published.body.data as { id: string; version: number };
}

function ask(headers: Headers, body: Record<string, unknown>) {
  return request(app).post("/api/v1/assistant/ask").set(headers).send(body);
}

beforeEach(() => {
  resetRateLimits();
});

afterEach(() => {
  useAssistantModelForTests(null);
});

// SOP documents ------------------------------------------------------------------------------------

describe("SOP documents (AIA-01, D-226)", () => {
  it("are drafted, published and read only by the branches and roles they are for", async () => {
    const { branch, keeper } = await shop();
    const cashier = await person(branch.id, ["assistant.use"]);
    const other = await person(branch.id, ["assistant.use"]);
    const draft = await sop(
      keeper.headers,
      { title: "Closing the till", body: "Count the cash at 10 pm.", branchId: branch.id },
      false,
    );
    expect((await request(app).get(`/api/v1/sops/${draft.id}`).set(cashier.headers)).status).toBe(
      404,
    );
    await request(app).post(`/api/v1/sops/${draft.id}/publish`).set(keeper.headers).send({});
    const read = await request(app).get(`/api/v1/sops/${draft.id}`).set(cashier.headers);
    expect(read.status).toBe(200);
    expect(read.body.data).toMatchObject({
      status: "published",
      version: 1,
      branch: { id: branch.id },
    });

    const forCashiers = await sop(keeper.headers, {
      title: "Cashier float",
      body: "The float is counted with the supervisor.",
      branchId: branch.id,
      roleIds: [cashier.role.id],
    });
    expect(
      (await request(app).get(`/api/v1/sops/${forCashiers.id}`).set(cashier.headers)).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/v1/sops/${forCashiers.id}`).set(other.headers)).status,
    ).toBe(404);

    // Another branch's document stays there.
    const elsewhere = await buildBranch(db);
    const farKeeper = await person(elsewhere.id, ["assistant.use", "sop.manage"]);
    const far = await sop(farKeeper.headers, {
      title: "Far away",
      body: "x",
      branchId: elsewhere.id,
    });
    expect((await request(app).get(`/api/v1/sops/${far.id}`).set(cashier.headers)).status).toBe(
      404,
    );

    const list = await request(app).get("/api/v1/sops?q=float").set(cashier.headers);
    expect(list.body.data.map((row: { id: string }) => row.id)).toEqual([forCashiers.id]);
  });

  it("keeps every-branch documents for those who see every branch", async () => {
    const { owner, keeper } = await shop();
    const refused = await request(app)
      .post("/api/v1/sops")
      .set(keeper.headers)
      .send({ title: "Everywhere", body: "x" });
    expect(refused.status).toBe(403);
    const made = await sop(owner.headers, {
      title: "Everywhere rule",
      body: "Greet every customer.",
    });
    expect(made.version).toBe(1);
  });

  it("counts versions, refuses stale and archived changes, and audits each", async () => {
    const { branch, keeper } = await shop();
    const doc = await sop(keeper.headers, {
      title: "Receiving",
      body: "Check dates.",
      branchId: branch.id,
    });
    const read = await request(app).get(`/api/v1/sops/${doc.id}`).set(keeper.headers);
    const changed = await request(app)
      .patch(`/api/v1/sops/${doc.id}`)
      .set(keeper.headers)
      .send({ body: "Check dates and seals.", ifUnmodifiedSince: read.body.data.updatedAt });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.data).toMatchObject({ version: 2, status: "published" });
    const stale = await request(app)
      .patch(`/api/v1/sops/${doc.id}`)
      .set(keeper.headers)
      .send({ title: "Receiving goods", ifUnmodifiedSince: "2020-01-01T00:00:00.000Z" });
    expect(stale.status).toBe(409);
    await request(app).post(`/api/v1/sops/${doc.id}/archive`).set(keeper.headers).send({});
    const archived = await request(app)
      .patch(`/api/v1/sops/${doc.id}`)
      .set(keeper.headers)
      .send({ title: "Receiving goods" });
    expect(archived.status).toBe(422);
    expect(archived.body.error.details.rule).toBe("SOP_ARCHIVED");
    const actions = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.entityId, doc.id));
    expect(actions.map((row) => row.action).sort()).toEqual([
      "sop.archived",
      "sop.created",
      "sop.published",
      "sop.updated",
    ]);
  });
});

// The assistant ------------------------------------------------------------------------------------

describe("the staff assistant (AIA-01, D-226)", () => {
  it("is unavailable until the owner turns it on", async () => {
    const branch = await buildBranch(db);
    const cashier = await person(branch.id, ["assistant.use"]);
    script([answer("Hello")]);
    const status = await request(app).get("/api/v1/assistant/status").set(cashier.headers);
    expect(status.body.data).toMatchObject({
      available: false,
      reason: "The owner has not turned on the AI assistant.",
      tools: [{ name: "search_sops", label: "SOP documents" }],
    });
    const refused = await ask(cashier.headers, { question: "When do we open?" });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.rule).toBe("ASSISTANT_UNAVAILABLE");
  });

  it("answers from the SOPs the asker may read, citing them", async () => {
    const { branch, keeper } = await shop();
    const cashier = await person(branch.id, ["assistant.use"]);
    const doc = await sop(keeper.headers, {
      title: "Closing the till assistant",
      category: "Cash",
      body: "Count the cash drawer at 10 pm with the supervisor and sign the sheet.",
      branchId: branch.id,
    });
    const run = script([
      toolUse("search_sops", { query: "closing till cash" }),
      answer("Count the drawer at 10 pm with your supervisor [S1]."),
    ]);
    const res = await ask(cashier.headers, { question: "How do I close the till?" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.answer).toMatchObject({
      role: "assistant",
      status: "answered",
      text: "Count the drawer at 10 pm with your supervisor [S1].",
      sources: [
        {
          key: "S1",
          type: "sop",
          id: doc.id,
          label: "Closing the till assistant",
          version: 1,
          cited: true,
        },
      ],
      queries: [],
    });
    expect(res.body.data.question).toMatchObject({
      role: "user",
      seq: 1,
      text: "How do I close the till?",
    });
    expect(res.body.data.conversation).toMatchObject({
      questions: 1,
      title: "How do I close the till?",
    });

    const first = run.calls[0];
    expect(first?.model).toBe("claude-opus-5-5");
    expect(first?.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(first?.fallbacks).toBe("default");
    expect(first?.thinking).toEqual({ type: "adaptive" });
    // Only the tools this cashier holds the permission for.
    expect(first?.tools?.map((tool) => ("name" in tool ? tool.name : null))).toEqual([
      "search_sops",
    ]);
    const [result] = lastToolResults(run.calls[1]);
    expect(result?.isError).toBe(false);
    expect(result?.body.documents).toEqual([
      expect.objectContaining({ source: "S1", title: "Closing the till assistant", version: 1 }),
    ]);

    const status = await request(app).get("/api/v1/assistant/status").set(cashier.headers);
    expect(status.body.data).toMatchObject({ available: true, questionsToday: 1, dailyLimit: 40 });
  });

  it("refuses tools the asker may not use and formats product prices", async () => {
    const { branch } = await shop();
    const clerk = await person(branch.id, ["assistant.use", "product.view"]);
    const tag = newId().slice(-6);
    const rice = await buildProduct(db, {
      name: `Assistant Miniket ${tag}`,
      variant: { pricePaisa: 72_500 },
    });
    const run = script([
      toolUse("run_report", {
        dataset: "sales",
        measures: ["netPaisa"],
        from: "2026-01-01",
        to: "2026-01-31",
      }),
      toolUse("find_products", { query: `Assistant Miniket ${tag}` }),
      answer("Miniket costs ৳725.00 [S1]."),
    ]);
    const res = await ask(clerk.headers, { question: "Price of miniket?" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [denied] = lastToolResults(run.calls[1]);
    expect(denied).toEqual({
      isError: true,
      body: { error: "The tool run_report is not available to this person" },
    });
    const [found] = lastToolResults(run.calls[2]);
    expect(found?.body.products).toEqual([
      expect.objectContaining({ source: "S1", variantId: rice.variant.id, price: "৳725.00" }),
    ]);
    expect(res.body.data.answer.sources).toEqual([
      expect.objectContaining({ key: "S1", type: "product", id: rice.variant.id, cited: true }),
    ]);
  });

  it("continues a conversation with the earlier exchange, for its owner only", async () => {
    const { branch } = await shop();
    const cashier = await person(branch.id, ["assistant.use"]);
    const stranger = await person(branch.id, ["assistant.use"]);
    const reviewer = await person(branch.id, ["assistant.use", "assistant.review"]);
    const run = script([answer("Hello [S9].")]);
    const first = await ask(cashier.headers, { question: "Hello?" });
    expect(first.body.data.answer.sources).toEqual([]);
    const conversationId = first.body.data.conversation.id as string;
    const second = await ask(cashier.headers, { conversationId, question: "And again?" });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.data.question.seq).toBe(3);
    expect(second.body.data.conversation.questions).toBe(2);
    const replayed = run.calls[1]?.messages ?? [];
    expect(replayed.map((entry: BetaMessageParam) => entry.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    expect(String(replayed[2]?.content)).toContain("And again?");

    expect((await ask(stranger.headers, { conversationId, question: "Mine?" })).status).toBe(404);
    expect(
      (
        await request(app)
          .get(`/api/v1/assistant/conversations/${conversationId}`)
          .set(stranger.headers)
      ).status,
    ).toBe(404);
    const others = await request(app)
      .get(`/api/v1/assistant/conversations?userId=${cashier.user.id}`)
      .set(stranger.headers);
    expect(others.status).toBe(403);
    const reviewed = await request(app)
      .get(`/api/v1/assistant/conversations/${conversationId}`)
      .set(reviewer.headers);
    expect(reviewed.status).toBe(200);
    expect(reviewed.body.data.messages.map((row: { seq: number }) => row.seq)).toEqual([
      1, 2, 3, 4,
    ]);
    const mine = await request(app).get("/api/v1/assistant/conversations").set(cashier.headers);
    expect(mine.body.data.map((row: { id: string }) => row.id)).toEqual([conversationId]);
  });

  it("gives reviewers a picker of who has conversations, id and name only", async () => {
    const { branch } = await shop();
    const asker = await person(branch.id, ["assistant.use"]);
    const quiet = await person(branch.id, ["assistant.use"]);
    const reviewer = await person(branch.id, ["assistant.use", "assistant.review"]);
    script([answer("Hello.")]);
    expect((await ask(asker.headers, { question: "Hello?" })).status).toBe(201);

    expect((await request(app).get("/api/v1/assistant/askers").set(asker.headers)).status).toBe(
      403,
    );
    const listed = await request(app)
      .get("/api/v1/assistant/askers?pageSize=100")
      .set(reviewer.headers);
    expect(listed.status, JSON.stringify(listed.body)).toBe(200);
    const ids = listed.body.data.map((row: { id: string }) => row.id);
    expect(ids).toContain(asker.user.id);
    expect(ids).not.toContain(quiet.user.id);
    const row = listed.body.data.find((item: { id: string }) => item.id === asker.user.id);
    expect(Object.keys(row).sort()).toEqual(["id", "name"]);

    const searched = await request(app)
      .get(`/api/v1/assistant/askers?q=${encodeURIComponent(asker.user.name)}`)
      .set(reviewer.headers);
    expect(searched.body.data.map((item: { id: string }) => item.id)).toContain(asker.user.id);
    const theirs = await request(app)
      .get(`/api/v1/assistant/conversations?userId=${asker.user.id}`)
      .set(reviewer.headers);
    expect(theirs.body.data).toHaveLength(1);
  });

  it("stores a declined answer without sending it back later", async () => {
    const { branch } = await shop();
    const cashier = await person(branch.id, ["assistant.use"]);
    const run = script([
      () => ({ content: [{ type: "text", text: "partial", citations: null }], stop: "refusal" }),
      answer("Fine."),
    ]);
    const first = await ask(cashier.headers, { question: "Something odd" });
    expect(first.body.data.answer).toMatchObject({
      status: "refused",
      text: "The assistant could not answer this question. Ask your manager, or rephrase it.",
    });
    await ask(cashier.headers, {
      conversationId: first.body.data.conversation.id,
      question: "Something else",
    });
    expect(run.calls[1]?.messages.map((entry: BetaMessageParam) => entry.role)).toEqual(["user"]);
  });

  it("stops a turn that keeps looking things up", async () => {
    const { branch } = await shop();
    const cashier = await person(branch.id, ["assistant.use"]);
    const run = script([toolUse("search_sops", { query: "anything" })]);
    const res = await ask(cashier.headers, { question: "Loop?" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.answer.status).toBe("incomplete");
    expect(run.calls).toHaveLength(8);
    const [stopped] = lastToolResults(run.calls.at(-1));
    expect(stopped?.isError).toBe(false);
    // The last round's calls are answered as stopped and stored, so a later turn stays valid.
    const transcript = await db.query.assistantMessages.findFirst({
      where: (table) => and(eq(table.id, res.body.data.answer.id), eq(table.role, "assistant")),
    });
    const tail = transcript?.transcript?.at(-1) as BetaMessageParam | undefined;
    expect(tail?.role).toBe("user");
  });

  it("holds each person to the daily question limit", async () => {
    const { branch } = await shop();
    const cashier = await person(branch.id, ["assistant.use"]);
    script([answer("Yes.")]);
    await db
      .insert(settings)
      .values({
        id: newId(),
        scope: "global",
        branchId: null,
        key: "assistant.dailyQuestionsPerUser",
        value: 1,
      })
      .onConflictDoUpdate({
        target: [settings.scope, settings.branchId, settings.key],
        set: { value: 1, updatedAt: new Date() },
      });
    try {
      expect((await ask(cashier.headers, { question: "One?" })).status).toBe(201);
      const second = await ask(cashier.headers, { question: "Two?" });
      expect(second.status).toBe(422);
      expect(second.body.error.details.rule).toBe("ASSISTANT_DAILY_LIMIT");
    } finally {
      await db
        .delete(settings)
        .where(
          and(eq(settings.scope, "global"), eq(settings.key, "assistant.dailyQuestionsPerUser")),
        );
    }
  });
});

describe("report questions (AIA-02, D-226)", () => {
  it("answers from the reporting store and shows the query that ran", async () => {
    const { branch } = await shop();
    const analyst = await person(branch.id, ["assistant.use", "analytics.view", "product.view"]);
    const rice = await buildProduct(db, { name: `Report rice ${newId().slice(-6)}` });
    const day = addBusinessDays(businessDateOf(new Date()), -3);
    await db.insert(factSalesDaily).values({
      businessDate: day,
      branchId: branch.id,
      variantId: rice.variant.id,
      channel: "pos",
      qtyMilli: 5000,
      grossPaisa: 400_000,
      discountPaisa: 0,
      netPaisa: 362_500,
      vatPaisa: 0,
      costPaisa: 300_000,
      returnsQtyMilli: 0,
      returnsPaisa: 0,
      returnsVatPaisa: 0,
      returnsCostPaisa: 0,
      lines: 3,
    });
    const report = {
      dataset: "sales",
      measures: ["netPaisa", "qtyMilli"],
      dimensions: ["branch"],
      from: day,
      to: day,
      filters: { branchIds: [branch.id], variantIds: [rice.variant.id] },
    };
    const run = script([
      toolUse("find_report_filters", { kind: "branch", query: branch.name }),
      toolUse("run_report", report),
      toolUse("run_report", { ...report, measures: ["marginPaisa"] }),
      answer("Net sales were ৳3,625.00 [S1]."),
    ]);
    const res = await ask(analyst.headers, { question: "Rice sales by branch on that day?" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const [filters] = lastToolResults(run.calls[1]);
    expect(filters?.body.matches).toEqual([{ id: branch.id, name: branch.name }]);
    const [ran] = lastToolResults(run.calls[2]);
    expect(ran?.body).toMatchObject({
      source: "S1",
      totalRows: 1,
      rows: [
        { Branch: branch.name, "Net sales (VAT included)": "৳3,625.00", "Quantity sold": "5" },
      ],
      totals: { "Net sales (VAT included)": "৳3,625.00" },
    });
    // Margin needs the profit-reports permission.
    const [margin] = lastToolResults(run.calls[3]);
    expect(margin?.isError).toBe(true);
    expect(margin?.body.error).toBe(
      "Cost, margin and stock value need the profit reports permission",
    );

    const [query] = res.body.data.answer.queries;
    expect(query).toMatchObject({ key: "S1", query: { dataset: "sales", from: day, to: day } });
    expect(query.description).toBe(
      `Sales and margin by product: Net sales (VAT included), Quantity sold by branch, ${day} to ${day}; branches: ${branch.name}; products: ${rice.product.name} — ${rice.variant.name}`,
    );
    expect(query.sql).toContain("fact_sales_daily");
    expect(query.params).toContain(branch.id);
    expect(query.result.totals).toEqual({ netPaisa: 362_500, qtyMilli: 5000 });
    expect(res.body.data.answer.sources).toEqual([
      expect.objectContaining({ key: "S1", type: "report", cited: true }),
    ]);
  });

  it("keeps report questions inside the asker's branches", async () => {
    const { branch } = await shop();
    const analyst = await person(branch.id, ["assistant.use", "analytics.view"]);
    const elsewhere = await buildBranch(db);
    const run = script([
      toolUse("find_report_filters", { kind: "branch", query: elsewhere.name }),
      toolUse("run_report", {
        dataset: "baskets",
        measures: ["bills"],
        from: "2026-01-01",
        to: "2026-01-31",
        filters: { branchIds: [elsewhere.id] },
      }),
      answer("I cannot see that branch."),
    ]);
    await ask(analyst.headers, { question: "Bills elsewhere?" });
    const [filters] = lastToolResults(run.calls[1]);
    expect(filters?.body.matches).toEqual([]);
    const [ran] = lastToolResults(run.calls[2]);
    expect(ran).toEqual({
      isError: true,
      body: { error: "You do not have access to this branch" },
    });
  });
});
