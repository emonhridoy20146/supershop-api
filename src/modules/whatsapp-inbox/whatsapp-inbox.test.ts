import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { env } from "../../config/env";
import { db } from "../../db/client";
import { orders, whatsappConversations } from "../../db/schema";
import { newId } from "../../lib/ids";
import { resetRateLimits } from "../../middleware/rate-limit";
import { systemRole } from "../../test/builders";
import { actor } from "../inventory/doc-test-helpers";
import {
  devChannelOutbox,
  logChannelProvider,
  putDevWhatsappMedia,
  setChannelProviderForTests,
} from "../messaging/providers";
import { onlineShop, type Headers } from "../store/test-support";

const app = createApp();
const SECRET = "inbox-test-secret";
const HOUR = 3_600_000;

beforeAll(async () => {
  await Promise.all(
    (["customer", "call_centre_agent", "picker"] as const).map((role) => systemRole(db, role)),
  );
  Object.assign(env, { WHATSAPP_APP_SECRET: SECRET });
  setChannelProviderForTests("whatsapp", logChannelProvider("whatsapp"));
});
afterAll(() => setChannelProviderForTests("whatsapp", undefined));
beforeEach(() => resetRateLimits());

const randomMobile = () => `017${String(Math.floor(Math.random() * 1e8)).padStart(8, "3")}`;

/** WhatsApp calls the webhook, signed with the app secret. */
async function deliver(messages: object[], profile?: { waId: string; name: string }) {
  const payload = JSON.stringify({
    entry: [
      {
        changes: [
          {
            value: {
              ...(profile
                ? { contacts: [{ wa_id: profile.waId, profile: { name: profile.name } }] }
                : {}),
              messages,
            },
          },
        ],
      },
    ],
  });
  const res = await request(app)
    .post("/api/v1/webhooks/whatsapp")
    .set("Content-Type", "application/json")
    .set(
      "X-Hub-Signature-256",
      `sha256=${createHmac("sha256", SECRET).update(payload).digest("hex")}`,
    )
    .send(payload);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as { messages: number };
}

async function scene() {
  const shop = await onlineShop();
  const { owner } = shop;
  await request(app)
    .put("/api/v1/settings/online.whatsappIntakeBranchId")
    .set(owner.headers)
    .send({ value: shop.branch.id })
    .expect(200);
  const agent = await actor(
    { roles: ["call_centre_agent"], branchIds: [shop.branch.id] },
    shop.branch.id,
  );
  const phone = randomMobile();
  const waId = `88${phone}`;
  const at = () => String(Math.floor(Date.now() / 1000));
  const text = (body: string) => ({
    id: `wamid.${newId()}`,
    from: waId,
    timestamp: at(),
    type: "text",
    text: { body },
  });
  const get = (headers: Headers, path: string) =>
    request(app).get(`/api/v1/whatsapp-inbox${path}`).set(headers);
  const post = (headers: Headers, path: string, body: object = {}) =>
    request(app).post(`/api/v1/whatsapp-inbox${path}`).set(headers).send(body);
  const conversationOf = async () => {
    const listed = await get(agent.headers, `?status=open&branchId=${shop.branch.id}`);
    return (listed.body.data as { id: string; phone: string }[]).find((row) => row.phone === phone);
  };
  return { shop, owner, agent, phone, waId, text, get, post, conversationOf };
}

describe("WhatsApp order intake (ONL-26, D-208)", () => {
  it("turns customer messages into a conversation, once each, with media kept when opened", async () => {
    const s = await scene();
    const first = s.text("Assalamu alaikum, I want to order\n2 kg rice\nSoybean oil 1 ltr");
    const sent = await deliver([first], { waId: s.waId, name: "Rahima" });
    expect(sent.messages).toBe(1);
    // WhatsApp retries: the same message is stored once.
    expect((await deliver([first])).messages).toBe(0);
    const mediaId = `media-${newId()}`;
    const photo = Buffer.from("\xff\xd8\xff\xe0fake-jpeg", "binary");
    putDevWhatsappMedia(mediaId, { mime: "image/jpeg", bytes: photo });
    await deliver([
      {
        id: `wamid.${newId()}`,
        from: s.waId,
        // WhatsApp stamps whole seconds; these came after the automatic reply.
        timestamp: String(Math.floor(Date.now() / 1000) + 2),
        type: "image",
        image: { id: mediaId, mime_type: "image/jpeg", caption: "This brand" },
      },
      {
        id: `wamid.${newId()}`,
        from: s.waId,
        timestamp: String(Math.floor(Date.now() / 1000) + 3),
        type: "location",
        location: {
          latitude: 23.810331,
          longitude: 90.412521,
          name: "Home",
          address: "12 College Road",
        },
      },
    ]);

    const row = await s.conversationOf();
    expect(row).toMatchObject({
      profileName: "Rahima",
      customer: null,
      assignedTo: null,
      unreadCount: 3,
      replyWindowOpen: true,
      lastMessage: { direction: "in", type: "location", text: "Home, 12 College Road" },
    });
    const id = row?.id ?? "";
    const unclaimed = await s.get(
      s.agent.headers,
      `?assigned=none&unread=true&branchId=${s.shop.branch.id}`,
    );
    expect(unclaimed.body.data.map((c: { id: string }) => c.id)).toContain(id);

    const thread = await s.get(s.agent.headers, `/${id}`);
    expect(thread.status, JSON.stringify(thread.body)).toBe(200);
    const messages = thread.body.data.messages as {
      id: string;
      direction: string;
      type: string;
      text: string | null;
      status: string | null;
      media: { url: string } | null;
      location: object | null;
    }[];
    // The automatic first reply went out after the first message.
    expect(messages.map((m) => [m.direction, m.type])).toEqual([
      ["in", "text"],
      ["out", "text"],
      ["in", "image"],
      ["in", "location"],
    ]);
    expect(messages[1]).toMatchObject({ status: "sent" });
    expect(messages[3]?.location).toEqual({ latE6: 23_810_331, lngE6: 90_412_521 });
    const url = messages[2]?.media?.url ?? "";
    const opened = await request(app).get(url).set(s.agent.headers);
    expect(opened.status).toBe(200);
    expect(opened.headers["content-type"]).toBe("image/jpeg");
    expect(Buffer.from(opened.body as Buffer).equals(photo)).toBe(true);
    // Kept: WhatsApp is not asked again.
    putDevWhatsappMedia(mediaId, { mime: "image/jpeg", bytes: Buffer.from("changed") });
    const again = await request(app).get(url).set(s.agent.headers);
    expect(Buffer.from(again.body as Buffer).equals(photo)).toBe(true);

    const suggested = await s.get(s.agent.headers, `/${id}/suggestions`);
    expect(suggested.status, JSON.stringify(suggested.body)).toBe(200);
    const lines = suggested.body.data.lines as {
      text: string;
      qtyMilli: number | null;
      matches: { name: string }[];
    }[];
    expect(lines.map((line) => [line.text, line.qtyMilli])).toEqual([
      ["Assalamu alaikum", null],
      ["I want to order", null],
      ["2 kg rice", 2_000],
      ["Soybean oil 1 ltr", 1_000],
    ]);
    expect(lines[3]?.matches.some((match) => match.name.includes("Soybean Oil"))).toBe(true);

    // Another branch's agent does not see it.
    const other = await onlineShop();
    const stranger = await actor(
      { roles: ["call_centre_agent"], branchIds: [other.branch.id] },
      other.branch.id,
    );
    expect((await s.get(stranger.headers, `/${id}`)).status).toBe(404);
    expect((await request(app).get(url).set(stranger.headers)).status).toBe(404);
  });

  it("replies within 24 hours, then only with the follow-up template", async () => {
    const s = await scene();
    await deliver([s.text("Do you have Miniket rice?")]);
    const id = (await s.conversationOf())?.id ?? "";
    const replyId = newId();
    const answered = await s.post(s.agent.headers, `/${id}/reply`, {
      id: replyId,
      kind: "text",
      text: "Yes, ৳78 a kg. How much would you like?",
    });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.data).toMatchObject({ unreadCount: 0, assignedTo: { id: s.agent.id } });
    expect(
      devChannelOutbox().some(
        (entry) => entry.request.to === s.phone && entry.request.text.startsWith("Yes, ৳78"),
      ),
    ).toBe(true);
    // The same reply again is not sent twice.
    await s
      .post(s.agent.headers, `/${id}/reply`, {
        id: replyId,
        kind: "text",
        text: "Yes, ৳78 a kg. How much would you like?",
      })
      .expect(200);
    const outbound = (await s.get(s.agent.headers, `/${id}`)).body.data.messages.filter(
      (m: { direction: string; sentBy: { id: string } | null }) =>
        m.direction === "out" && m.sentBy,
    );
    expect(outbound).toHaveLength(1);

    await db
      .update(whatsappConversations)
      .set({ lastInboundAt: new Date(Date.now() - 25 * HOUR) })
      .where(eq(whatsappConversations.id, id));
    const late = await s.post(s.agent.headers, `/${id}/reply`, {
      id: newId(),
      kind: "text",
      text: "Hello?",
    });
    expect(late.status).toBe(422);
    expect(late.body.error.details.rule).toBe("WHATSAPP_WINDOW_CLOSED");
    // The follow-up needs an approved template.
    const unmapped = await s.post(s.agent.headers, `/${id}/reply`, {
      id: newId(),
      kind: "follow_up",
    });
    expect(unmapped.body.error.details.rule).toBe("WHATSAPP_WINDOW_CLOSED");
    await request(app)
      .put("/api/v1/messages/whatsapp-templates/whatsapp_follow_up")
      .set(s.owner.headers)
      .send({ name: "agent_follow_up", language: "en" })
      .expect(200);
    const followed = await s.post(s.agent.headers, `/${id}/reply`, {
      id: newId(),
      kind: "follow_up",
    });
    expect(followed.status, JSON.stringify(followed.body)).toBe(200);
    expect(followed.body.data.lastMessage).toMatchObject({ direction: "out", type: "template" });
    expect(
      devChannelOutbox().some(
        (entry) =>
          entry.request.to === s.phone && entry.request.whatsapp?.name === "agent_follow_up",
      ),
    ).toBe(true);
  });

  it("places the order from the conversation and tells the customer in the chat", async () => {
    const s = await scene();
    await deliver([s.text("1 Soybean oil please, I will collect")], {
      waId: s.waId,
      name: "Karim",
    });
    const id = (await s.conversationOf())?.id ?? "";
    const body = {
      id: newId(),
      branchId: s.shop.branch.id,
      source: "whatsapp",
      conversationId: id,
      customer: { phone: s.phone, name: "Karim Uddin" },
      fulfilment: "pickup",
      lines: [{ variantId: s.shop.oil.variant.id, qtyMilli: 1_000 }],
    };
    expect(
      (
        await request(app)
          .post("/api/v1/orders")
          .set(s.agent.headers)
          .send({ ...body, source: "phone" })
      ).status,
    ).toBe(400);
    const placed = await request(app).post("/api/v1/orders").set(s.agent.headers).send(body);
    expect(placed.status, JSON.stringify(placed.body)).toBe(201);
    expect(placed.body.data).toMatchObject({ source: "whatsapp", totalPaisa: 23_000 });
    const [order] = await db.select().from(orders).where(eq(orders.id, body.id));
    expect(order?.whatsappConversationId).toBe(id);
    const thread = await s.get(s.agent.headers, `/${id}`);
    expect(thread.body.data).toMatchObject({
      customer: { id: order?.customerId, name: "Karim Uddin" },
      orders: [{ id: body.id, number: placed.body.data.number, totalPaisa: 23_000 }],
    });
    const told = (thread.body.data.messages as { orderId: string | null; text: string }[]).find(
      (m) => m.orderId === body.id,
    );
    expect(told?.text).toContain(placed.body.data.number);
    // The customer's next order request reads only what came after this order.
    const suggested = await s.get(s.agent.headers, `/${id}/suggestions`);
    expect(suggested.body.data.lines).toEqual([]);
  });

  it("is claimed, handed over by managers only, moved, closed and reopened", async () => {
    const s = await scene();
    await deliver([s.text("Hi")]);
    const id = (await s.conversationOf())?.id ?? "";
    const colleague = await actor(
      { roles: ["call_centre_agent"], branchIds: [s.shop.branch.id] },
      s.shop.branch.id,
    );
    const claimed = await s.post(s.agent.headers, `/${id}/assign`, { userId: s.agent.id });
    expect(claimed.body.data.assignedTo).toMatchObject({ id: s.agent.id });
    expect((await s.post(s.agent.headers, `/${id}/assign`, { userId: colleague.id })).status).toBe(
      403,
    );
    const handed = await s.post(s.owner.headers, `/${id}/assign`, { userId: colleague.id });
    expect(handed.body.data.assignedTo).toMatchObject({ id: colleague.id });
    const mine = await s.get(colleague.headers, `?assigned=me&branchId=${s.shop.branch.id}`);
    expect(mine.body.data.map((c: { id: string }) => c.id)).toContain(id);

    const second = await onlineShop();
    expect(
      (await s.post(s.agent.headers, `/${id}/transfer`, { branchId: second.branch.id })).status,
    ).toBe(403);
    const moved = await s.post(s.owner.headers, `/${id}/transfer`, {
      branchId: second.branch.id,
      note: "Lives nearer",
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.data).toMatchObject({ branch: { id: second.branch.id }, assignedTo: null });
    expect((await s.get(s.agent.headers, `/${id}`)).status).toBe(404);

    const closed = await s.post(s.owner.headers, `/${id}/close`, { note: "Answered" });
    expect(closed.body.data).toMatchObject({ status: "closed", unreadCount: 0 });
    expect(
      (await s.post(s.owner.headers, `/${id}/reply`, { id: newId(), kind: "text", text: "x" }))
        .status,
    ).toBe(409);
    // A new message starts a new conversation; the old one cannot be reopened beside it.
    await deliver([s.text("Me again")]);
    const fresh = await s.conversationOf();
    expect(fresh?.id).toBeDefined();
    expect(fresh?.id).not.toBe(id);
    expect((await s.post(s.owner.headers, `/${id}/reopen`)).status).toBe(409);
    await s.post(s.owner.headers, `/${fresh?.id ?? ""}/close`).expect(200);
    const reopened = await s.post(s.owner.headers, `/${id}/reopen`);
    expect(reopened.body.data).toMatchObject({ status: "open", closedAt: null });
  });
});
