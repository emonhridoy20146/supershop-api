import {
  BANNER_PLACEMENTS,
  SUBSTITUTION_PREFERENCES,
  DELIVERY_SPEEDS,
  ORDER_RETURN_REASONS,
  ORDER_FULFILMENTS,
  type GeoPolygon,
  ORDER_ITEM_STATUSES,
  ORDER_PAYMENT_METHODS,
  ORDER_SOURCES,
  ORDER_STATUSES,
  DELIVERY_PROOF_TYPES,
  ORDER_SCHEDULE_FREQUENCIES,
  ORDER_SCHEDULE_RUN_OUTCOMES,
  ORDER_SCHEDULE_STATUSES,
  ORDER_PROBLEM_KINDS,
  ORDER_PROBLEM_REMEDIES,
  ORDER_PROBLEM_STATUSES,
  type GeoPoint,
  WHATSAPP_CONVERSATION_STATUSES,
  WHATSAPP_MESSAGE_DIRECTIONS,
  WHATSAPP_MESSAGE_TYPES,
  DARK_STORE_STAGES,
  RIDER_TRIP_STATUSES,
  MASKED_CALL_DIRECTIONS,
  MASKED_CALL_STATUSES,
  type GeocodedAddressDto,
  SUBSTITUTION_PROPOSAL_STATUSES,
} from "@supershop/shared";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  time,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { products, variants } from "./catalog";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  timestamptz,
  updatedAt,
} from "./columns";
import { customers } from "./customers";
import { files } from "./files";
import { branches } from "./org";
import { sales } from "./sales";
import { shifts } from "./tills";
import { users } from "./users";

export const orderStatus = pgEnum("order_status", ORDER_STATUSES);
export const orderFulfilment = pgEnum("order_fulfilment", ORDER_FULFILMENTS);
export const orderSource = pgEnum("order_source", ORDER_SOURCES);
export const orderPaymentMethod = pgEnum("order_payment_method", ORDER_PAYMENT_METHODS);
export const orderItemStatus = pgEnum("order_item_status", ORDER_ITEM_STATUSES);
export const bannerPlacement = pgEnum("banner_placement", BANNER_PLACEMENTS);
/** ONL-31 */
export const orderReturnReason = pgEnum("order_return_reason", ORDER_RETURN_REASONS);
/** ONL-21 */
export const deliverySpeed = pgEnum("delivery_speed", DELIVERY_SPEEDS);
/** ONL-19 */
export const substitutionPreference = pgEnum("substitution_preference", SUBSTITUTION_PREFERENCES);
/** ONL-15 (D-172) */
export const deliveryProofType = pgEnum("delivery_proof_type", DELIVERY_PROOF_TYPES);
/** ONL-17 (D-172) */
export const orderScheduleFrequency = pgEnum(
  "order_schedule_frequency",
  ORDER_SCHEDULE_FREQUENCIES,
);
export const orderScheduleStatus = pgEnum("order_schedule_status", ORDER_SCHEDULE_STATUSES);
export const orderScheduleRunOutcome = pgEnum(
  "order_schedule_run_outcome",
  ORDER_SCHEDULE_RUN_OUTCOMES,
);

/** ONL-03: the areas a branch delivers to, with the fee and the minimum order. */
export const deliveryZones = pgTable(
  "delivery_zones",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    name: text().notNull(),
    /** Areas (thana / union / area names) and postcodes served; matched case-insensitively. */
    areas: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    postcodes: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** INT-11 (D-171): the zone drawn on the map; a pinned address inside it is served. */
    polygon: jsonb().$type<GeoPolygon>(),
    feePaisa: paisaColumn().notNull(),
    minOrderPaisa: paisaColumn().notNull().default(0),
    /** ONL-21: express delivery here: fee + surcharge, within the minutes. */
    expressEnabled: boolean().notNull().default(false),
    expressSurchargePaisa: paisaColumn().notNull().default(0),
    expressMinutes: integer().notNull().default(60),
    nextDayEnabled: boolean().notNull().default(true),
    isActive: boolean().notNull().default(true),
    sortOrder: integer().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("delivery_zones_branch_name_uq").on(t.branchId, sql`lower(${t.name})`),
    index("delivery_zones_created_by_idx").on(t.createdBy),
    index("delivery_zones_updated_by_idx").on(t.updatedBy),
    check("delivery_zones_amounts_ck", sql`${t.feePaisa} >= 0 and ${t.minOrderPaisa} >= 0`),
    check(
      "delivery_zones_express_ck",
      sql`${t.expressSurchargePaisa} >= 0 and ${t.expressMinutes} between 15 and 720`,
    ),
  ],
);

/** ONL-02/20: weekly delivery windows of a branch, each with how many orders it takes. */
export const deliverySlots = pgTable(
  "delivery_slots",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    weekday: smallint().notNull(),
    startTime: time().notNull(),
    endTime: time().notNull(),
    capacity: integer().notNull(),
    /** Orders for the slot close this many minutes before it starts. */
    cutoffMinutes: integer().notNull().default(60),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    unique("delivery_slots_window_uq").on(t.branchId, t.weekday, t.startTime),
    index("delivery_slots_created_by_idx").on(t.createdBy),
    index("delivery_slots_updated_by_idx").on(t.updatedBy),
    check(
      "delivery_slots_ck",
      sql`${t.weekday} between 0 and 6 and ${t.endTime} > ${t.startTime} and ${t.capacity} > 0 and ${t.cutoffMinutes} between 0 and 10080`,
    ),
  ],
);

/** ONL-02: a shopper's cart — a signed-in customer's, or an anonymous one by token hash. */
export const carts = pgTable(
  "carts",
  {
    id: id(),
    customerId: uuid().references(() => customers.id, restrict),
    /** SHA-256 of the anonymous cart token; the token itself is never stored. */
    tokenHash: text(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    expiresAt: timestamptz().notNull(),
  },
  (t) => [
    uniqueIndex("carts_customer_uq")
      .on(t.customerId)
      .where(sql`${t.customerId} is not null`),
    uniqueIndex("carts_token_uq")
      .on(t.tokenHash)
      .where(sql`${t.tokenHash} is not null`),
    index("carts_branch_idx").on(t.branchId),
    index("carts_expires_idx").on(t.expiresAt),
    check("carts_owner_ck", sql`(${t.customerId} is null) <> (${t.tokenHash} is null)`),
  ],
);

export const cartItems = pgTable(
  "cart_items",
  {
    id: id(),
    cartId: uuid()
      .notNull()
      .references(() => carts.id, { onDelete: "cascade", onUpdate: "restrict" }),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
    /** ONL-19: this product's own choice; null = the order's. */
    substitution: substitutionPreference(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("cart_items_variant_uq").on(t.cartId, t.variantId),
    index("cart_items_variant_id_idx").on(t.variantId),
    check("cart_items_qty_ck", sql`${t.qtyMilli} > 0`),
  ],
);

/**
 * ONL-02…12: an online order. Prices are fixed when it is placed and recomputed by the server;
 * at packing it becomes a normal sale (`sale_id`, ONL-07). Status moves only along the workflow
 * (shared `ORDER_TRANSITIONS`), each move written to `order_events`.
 */
export const orders = pgTable(
  "orders",
  {
    id: id(),
    number: text().notNull().unique("orders_number_uq"),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    /** Name and phone as given with the order. */
    contactName: text().notNull(),
    contactPhone: text().notNull(),
    fulfilment: orderFulfilment().notNull(),
    /** Delivery address as given (structured, ONL-35). */
    address: jsonb().$type<Record<string, unknown>>(),
    zoneId: uuid().references(() => deliveryZones.id, restrict),
    slotId: uuid().references(() => deliverySlots.id, restrict),
    slotDate: date({ mode: "string" }),
    status: orderStatus().notNull().default("placed"),
    source: orderSource().notNull(),
    paymentMethod: orderPaymentMethod().notNull(),
    /** ONL-19: what to do when a product is out at picking. */
    substitutionPreference: substitutionPreference().notNull().default("call_me"),
    /** ONL-21 */
    speed: deliverySpeed().notNull().default("scheduled"),
    /** ONL-20: expected delivery (or ready-for-pickup) time; moved on when it is announced late. */
    etaAt: timestamptz(),
    delayNotifiedAt: timestamptz(),
    /** ONL-33: Digital Commerce Guideline deadlines, fixed when placed. */
    handoverBy: timestamptz(),
    deliverBy: timestamptz(),
    /** ONL-31: the rider asked for it to be taken back, why and when. */
    returnRequestReason: orderReturnReason(),
    returnRequestNote: text(),
    returnRequestedAt: timestamptz(),
    returnRequestedBy: uuid().references(() => users.id, restrict),
    subtotalPaisa: paisaColumn().notNull(),
    discountPaisa: paisaColumn().notNull().default(0),
    deliveryFeePaisa: paisaColumn().notNull().default(0),
    pointsRedeemed: integer().notNull().default(0),
    pointsValuePaisa: paisaColumn().notNull().default(0),
    totalPaisa: paisaColumn().notNull(),
    couponCode: text(),
    note: text(),
    saleId: uuid(),
    saleSoldAt: timestamptz(),
    assignedTo: uuid().references(() => users.id, restrict),
    /** COD taken at the door, and the cashier shift it was handed in to (ONL-08). */
    codCollectedPaisa: paisaColumn(),
    /** ONL-30 (D-210): the part of the cash on delivery paid by Bangla QR at the door. */
    codQrPaisa: paisaColumn().notNull().default(0),
    codSettledShiftId: uuid().references(() => shifts.id, restrict),
    codSettledAt: timestamptz(),
    cancelReason: text(),
    placedAt: timestamptz().notNull(),
    confirmedAt: timestamptz(),
    packedAt: timestamptz(),
    deliveredAt: timestamptz(),
    cancelledAt: timestamptz(),
    /** ONL-14 (D-170): an order to be paid online is cancelled if still unpaid at this time. */
    onlinePayBy: timestamptz(),
    /** Staff who keyed a phone, WhatsApp or Facebook order (ONL-12). */
    enteredBy: uuid().references(() => users.id, restrict),
    /**
     * ONL-24 (D-207): a replacement for an order problem — the original order, and the store
     * credit (given back by the problem's return) the replacement's sale spends first.
     */
    replacementOfId: uuid().references((): AnyPgColumn => orders.id, restrict),
    replacementCreditPaisa: paisaColumn().notNull().default(0),
    /** ONL-26 (D-208): the WhatsApp conversation the order was taken from. */
    whatsappConversationId: uuid().references(
      (): AnyPgColumn => whatsappConversations.id,
      restrict,
    ),
    /** ONL-15 (D-172): HMAC of the customer's delivery code, and wrong tries so far. */
    deliveryOtpHash: text(),
    deliveryOtpAttempts: smallint().notNull().default(0),
    /** ONL-15: how the handover was proven, the photo, and where the rider was. */
    deliveryProof: deliveryProofType(),
    deliveryProofFileId: uuid().references(() => files.id, restrict),
    deliveredLocation: jsonb().$type<GeoPoint>(),
    /** ONL-15: the rider's own order of stops (1 = first). */
    routePosition: smallint(),
    /** ONL-27 (D-209): the bay a packed order waits in for its rider. */
    handoverBay: text(),
    /**
     * INT-15 (D-216): the address as the geocoder read it, beside (never over) the typed one;
     * set by the `address-geocode` job, which tries each order once.
     */
    geocoded: jsonb().$type<GeocodedAddressDto>(),
    geocodeAttemptedAt: timestamptz(),
    /** ONL-28 (D-209): the rider trip that carries it. */
    tripId: uuid().references((): AnyPgColumn => riderTrips.id, restrict),
    /** ONL-17: the scheduled order that placed it. */
    scheduleId: uuid().references((): AnyPgColumn => orderSchedules.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("orders_branch_status_idx").on(t.branchId, t.status, t.placedAt),
    index("orders_delivery_proof_file_id_idx").on(t.deliveryProofFileId),
    index("orders_schedule_id_idx").on(t.scheduleId),
    check(
      "orders_delivery_proof_ck",
      sql`(${t.deliveryProof} = 'photo') = (${t.deliveryProofFileId} is not null)`,
    ),
    index("orders_customer_idx").on(t.customerId, t.placedAt),
    index("orders_zone_id_idx").on(t.zoneId),
    index("orders_slot_idx").on(t.slotId, t.slotDate),
    index("orders_assigned_to_idx").on(t.assignedTo),
    index("orders_cod_settled_shift_id_idx").on(t.codSettledShiftId),
    index("orders_entered_by_idx").on(t.enteredBy),
    index("orders_eta_idx").on(t.etaAt),
    index("orders_return_requested_by_idx").on(t.returnRequestedBy),
    index("orders_whatsapp_conversation_id_idx").on(t.whatsappConversationId),
    index("orders_trip_id_idx").on(t.tripId),
    check(
      "orders_return_request_ck",
      sql`(${t.returnRequestReason} is null) = (${t.returnRequestedAt} is null)`,
    ),
    uniqueIndex("orders_sale_uq")
      .on(t.saleId)
      .where(sql`${t.saleId} is not null`),
    foreignKey({
      name: "orders_sale_fk",
      columns: [t.saleId, t.saleSoldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check(
      "orders_amounts_ck",
      sql`${t.subtotalPaisa} >= 0 and ${t.discountPaisa} >= 0 and ${t.deliveryFeePaisa} >= 0 and ${t.pointsRedeemed} >= 0 and ${t.pointsValuePaisa} >= 0 and ${t.totalPaisa} >= 0 and ${t.totalPaisa} = ${t.subtotalPaisa} - ${t.discountPaisa} + ${t.deliveryFeePaisa} - ${t.pointsValuePaisa}`,
    ),
    check(
      "orders_delivery_ck",
      sql`(${t.fulfilment} = 'delivery') = (${t.address} is not null and ${t.zoneId} is not null)`,
    ),
    check("orders_slot_ck", sql`(${t.slotId} is null) = (${t.slotDate} is null)`),
    check("orders_sale_ck", sql`(${t.saleId} is null) = (${t.saleSoldAt} is null)`),
    check("orders_cod_ck", sql`${t.codCollectedPaisa} >= 0 and ${t.codQrPaisa} >= 0`),
    check(
      "orders_cancel_ck",
      sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null and ${t.cancelReason} is not null)`,
    ),
  ],
);

export const orderItems = pgTable(
  "order_items",
  {
    id: id(),
    orderId: uuid()
      .notNull()
      .references(() => orders.id, restrict),
    lineNo: smallint().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
    pickedMilli: milliColumn(),
    /** The price per base unit when the order was placed (VAT inclusive). */
    unitPricePaisa: paisaColumn().notNull(),
    lineTotalPaisa: paisaColumn().notNull(),
    substituteVariantId: uuid().references(() => variants.id, restrict),
    status: orderItemStatus().notNull().default("pending"),
    note: text(),
    /** ONL-19: this line's own choice; null = the order's. */
    substitution: substitutionPreference(),
  },
  (t) => [
    unique("order_items_line_uq").on(t.orderId, t.lineNo),
    index("order_items_variant_id_idx").on(t.variantId),
    index("order_items_substitute_variant_id_idx").on(t.substituteVariantId),
    check(
      "order_items_ck",
      sql`${t.qtyMilli} > 0 and ${t.pickedMilli} >= 0 and ${t.unitPricePaisa} >= 0 and ${t.lineTotalPaisa} >= 0`,
    ),
    check(
      "order_items_substitute_ck",
      sql`(${t.status} = 'substituted') = (${t.substituteVariantId} is not null)`,
    ),
  ],
);

/** ONL-05: every status move of an order, with who and why. Append-only. */
export const orderEvents = pgTable(
  "order_events",
  {
    id: id(),
    orderId: uuid()
      .notNull()
      .references(() => orders.id, restrict),
    status: orderStatus().notNull(),
    note: text(),
    actorId: uuid().references(() => users.id, restrict),
    at: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    index("order_events_order_idx").on(t.orderId, t.at),
    index("order_events_actor_id_idx").on(t.actorId),
  ],
);

/** ONL-13: storefront and customer-display banners, scheduled. */
export const banners = pgTable(
  "banners",
  {
    id: id(),
    title: text().notNull(),
    imageFileId: uuid()
      .notNull()
      .references(() => files.id, restrict),
    link: text(),
    placement: bannerPlacement().notNull(),
    sortOrder: integer().notNull().default(0),
    startsAt: timestamptz(),
    endsAt: timestamptz(),
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("banners_placement_idx").on(t.placement, t.sortOrder),
    index("banners_image_file_id_idx").on(t.imageFileId),
    index("banners_created_by_idx").on(t.createdBy),
    index("banners_updated_by_idx").on(t.updatedBy),
    check("banners_window_ck", sql`${t.endsAt} > ${t.startsAt}`),
  ],
);

/** ONL-13: products the storefront home shows first, in this order (business-wide). */
export const featuredProducts = pgTable(
  "featured_products",
  {
    productId: uuid()
      .primaryKey()
      .references(() => products.id, restrict),
    sortOrder: integer().notNull(),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    index("featured_products_sort_idx").on(t.sortOrder),
    index("featured_products_created_by_idx").on(t.createdBy),
  ],
);

/**
 * ONL-32: a rider's cash on delivery handed in to a cashier's shift — what the orders took, what
 * was counted, and the variance. Append-only (one row per settlement id).
 */
export const codDeposits = pgTable(
  "cod_deposits",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    shiftId: uuid()
      .notNull()
      .references(() => shifts.id, restrict),
    riderId: uuid().references(() => users.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    orderCount: integer().notNull(),
    expectedPaisa: paisaColumn().notNull(),
    countedPaisa: paisaColumn().notNull(),
    variancePaisa: paisaColumn().notNull(),
    createdAt: createdAt(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
  },
  (t) => [
    index("cod_deposits_branch_date_idx").on(t.branchId, t.businessDate),
    index("cod_deposits_rider_idx").on(t.riderId, t.businessDate),
    index("cod_deposits_shift_id_idx").on(t.shiftId),
    index("cod_deposits_created_by_idx").on(t.createdBy),
    check(
      "cod_deposits_amounts_ck",
      sql`${t.orderCount} > 0 and ${t.expectedPaisa} >= 0 and ${t.countedPaisa} >= 0 and ${t.variancePaisa} = ${t.countedPaisa} - ${t.expectedPaisa}`,
    ),
  ],
);

/**
 * ONL-15 (D-172): riders' positions while they have orders out, for the customer's tracking page.
 * Micro-degrees (integers). Deleted after `online.riderLocationRetentionDays`.
 */
export const riderLocations = pgTable(
  "rider_locations",
  {
    id: id(),
    riderId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    latE6: integer().notNull(),
    lngE6: integer().notNull(),
    accuracyM: integer(),
    recordedAt: timestamptz().notNull(),
  },
  (t) => [
    index("rider_locations_rider_idx").on(t.riderId, t.recordedAt),
    index("rider_locations_branch_idx").on(t.branchId, t.recordedAt),
    index("rider_locations_recorded_idx").on(t.recordedAt),
    check("rider_locations_accuracy_ck", sql`${t.accuracyM} is null or ${t.accuracyM} >= 0`),
  ],
);

/** ONL-17 (D-172): a customer's scheduled or recurring basket. */
export const orderSchedules = pgTable(
  "order_schedules",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    name: text().notNull(),
    fulfilment: orderFulfilment().notNull(),
    address: jsonb().$type<Record<string, unknown>>(),
    slotId: uuid().references(() => deliverySlots.id, restrict),
    paymentMethod: orderPaymentMethod().notNull(),
    substitutionPreference: substitutionPreference().notNull().default("call_me"),
    note: text(),
    frequency: orderScheduleFrequency().notNull(),
    status: orderScheduleStatus().notNull().default("active"),
    /** The next day an order is placed; null once ended or cancelled. */
    nextRunOn: date({ mode: "string" }),
    endsOn: date({ mode: "string" }),
    skipNext: boolean().notNull().default(false),
    /** The customer's user account (runs price as that customer). */
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("order_schedules_customer_idx").on(t.customerId, t.status),
    index("order_schedules_branch_idx").on(t.branchId, t.status),
    index("order_schedules_due_idx").on(t.status, t.nextRunOn),
    index("order_schedules_slot_id_idx").on(t.slotId),
    index("order_schedules_created_by_idx").on(t.createdBy),
    check(
      "order_schedules_address_ck",
      sql`${t.fulfilment} = 'pickup' or ${t.address} is not null`,
    ),
    check(
      "order_schedules_next_ck",
      sql`(${t.status} in ('active', 'paused')) = (${t.nextRunOn} is not null)`,
    ),
  ],
);

export const orderScheduleLines = pgTable(
  "order_schedule_lines",
  {
    id: id(),
    scheduleId: uuid()
      .notNull()
      .references(() => orderSchedules.id, restrict),
    lineNo: smallint().notNull(),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
    substitution: substitutionPreference(),
  },
  (t) => [
    uniqueIndex("order_schedule_lines_no_uq").on(t.scheduleId, t.lineNo),
    uniqueIndex("order_schedule_lines_variant_uq").on(t.scheduleId, t.variantId),
    index("order_schedule_lines_variant_id_idx").on(t.variantId),
    check("order_schedule_lines_qty_ck", sql`${t.qtyMilli} > 0`),
  ],
);

/** ONL-17: each run of a schedule — one per run day. */
export const orderScheduleRuns = pgTable(
  "order_schedule_runs",
  {
    id: id(),
    scheduleId: uuid()
      .notNull()
      .references(() => orderSchedules.id, restrict),
    runOn: date({ mode: "string" }).notNull(),
    outcome: orderScheduleRunOutcome().notNull(),
    orderId: uuid().references(() => orders.id, restrict),
    message: text(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("order_schedule_runs_day_uq").on(t.scheduleId, t.runOn),
    index("order_schedule_runs_order_id_idx").on(t.orderId),
    check(
      "order_schedule_runs_order_ck",
      sql`(${t.outcome} in ('placed', 'partial')) = (${t.orderId} is not null)`,
    ),
  ],
);

/**
 * ONL-16 (D-172): products bought together, learnt each night from recent sales. A derived table:
 * rebuilt in full by the `product-affinity` job. Ratios are basis points (integers).
 */
export const productAffinities = pgTable(
  "product_affinities",
  {
    productId: uuid()
      .notNull()
      .references(() => products.id, restrict),
    relatedProductId: uuid()
      .notNull()
      .references(() => products.id, restrict),
    /** Sales with both products. */
    pairCount: integer().notNull(),
    /** Of the sales with `productId`, the share that also had the related one. */
    confidenceBp: integer().notNull(),
    /** Confidence over the related product's own share of sales (10 000 = independent). */
    liftBp: integer().notNull(),
    computedAt: timestamptz().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.relatedProductId] }),
    index("product_affinities_related_idx").on(t.relatedProductId),
    check("product_affinities_pair_ck", sql`${t.productId} <> ${t.relatedProductId}`),
  ],
);

export const orderProblemKind = pgEnum("order_problem_kind", ORDER_PROBLEM_KINDS);
export const orderProblemRemedy = pgEnum("order_problem_remedy", ORDER_PROBLEM_REMEDIES);
export const orderProblemStatus = pgEnum("order_problem_status", ORDER_PROBLEM_STATUSES);

/**
 * ONL-24 (D-207): a customer's "report a problem" on a delivered order. Approval takes the
 * goods back through a sale return (refund, wallet credit, or store credit spent by a
 * replacement order).
 */
export const orderProblems = pgTable(
  "order_problems",
  {
    id: id(),
    orderId: uuid()
      .notNull()
      .references(() => orders.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    status: orderProblemStatus().notNull().default("open"),
    requestedRemedy: orderProblemRemedy().notNull(),
    remedy: orderProblemRemedy(),
    note: text().notNull(),
    fresh: boolean().notNull(),
    windowEndsAt: timestamptz().notNull(),
    saleReturnId: uuid(),
    replacementOrderId: uuid().references((): AnyPgColumn => orders.id, restrict),
    resolutionNote: text(),
    resolvedAt: timestamptz(),
    resolvedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("order_problems_order_id_idx").on(t.orderId),
    index("order_problems_branch_status_idx").on(t.branchId, t.status, t.createdAt),
    index("order_problems_customer_id_idx").on(t.customerId),
    index("order_problems_replacement_order_id_idx").on(t.replacementOrderId),
    index("order_problems_resolved_by_idx").on(t.resolvedBy),
    check(
      "order_problems_resolution_ck",
      sql`(${t.status} = 'open') = (${t.resolvedAt} is null) and (${t.status} = 'approved') = (${t.remedy} is not null)`,
    ),
  ],
);

export const orderProblemLines = pgTable(
  "order_problem_lines",
  {
    problemId: uuid()
      .notNull()
      .references(() => orderProblems.id, restrict),
    itemId: uuid()
      .notNull()
      .references(() => orderItems.id, restrict),
    kind: orderProblemKind().notNull(),
    qtyMilli: milliColumn().notNull(),
    approvedQtyMilli: milliColumn(),
  },
  (t) => [
    primaryKey({ columns: [t.problemId, t.itemId] }),
    index("order_problem_lines_item_id_idx").on(t.itemId),
    check(
      "order_problem_lines_qty_ck",
      sql`${t.qtyMilli} > 0 and (${t.approvedQtyMilli} is null or ${t.approvedQtyMilli} between 0 and ${t.qtyMilli})`,
    ),
  ],
);

// ONL-26 (D-208): WhatsApp order intake ------------------------------------------------------------

export const whatsappConversationStatus = pgEnum(
  "whatsapp_conversation_status",
  WHATSAPP_CONVERSATION_STATUSES,
);
export const whatsappMessageDirection = pgEnum(
  "whatsapp_message_direction",
  WHATSAPP_MESSAGE_DIRECTIONS,
);
export const whatsappMessageType = pgEnum("whatsapp_message_type", WHATSAPP_MESSAGE_TYPES);

/** A customer's chat with the shop's WhatsApp number; one open conversation per phone. */
export const whatsappConversations = pgTable(
  "whatsapp_conversations",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    phone: text().notNull(),
    profileName: text(),
    customerId: uuid().references(() => customers.id, restrict),
    status: whatsappConversationStatus().notNull().default("open"),
    assignedTo: uuid().references(() => users.id, restrict),
    unreadCount: integer().notNull().default(0),
    lastMessageAt: timestamptz().notNull(),
    lastInboundAt: timestamptz(),
    closedAt: timestamptz(),
    closedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("whatsapp_conversations_open_phone_uq")
      .on(t.phone)
      .where(sql`${t.status} = 'open'`),
    index("whatsapp_conversations_branch_idx").on(t.branchId, t.status, t.lastMessageAt),
    index("whatsapp_conversations_phone_idx").on(t.phone),
    index("whatsapp_conversations_customer_id_idx").on(t.customerId),
    index("whatsapp_conversations_assigned_to_idx").on(t.assignedTo),
    index("whatsapp_conversations_closed_by_idx").on(t.closedBy),
    check("whatsapp_conversations_unread_ck", sql`${t.unreadCount} >= 0`),
    check(
      "whatsapp_conversations_closed_ck",
      sql`(${t.status} = 'closed') = (${t.closedAt} is not null)`,
    ),
  ],
);

/** What was said in a conversation: received from the customer or sent by an agent. */
export const whatsappMessages = pgTable(
  "whatsapp_messages",
  {
    id: id(),
    conversationId: uuid()
      .notNull()
      .references(() => whatsappConversations.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    direction: whatsappMessageDirection().notNull(),
    type: whatsappMessageType().notNull(),
    /** Inbound: WhatsApp's message id (the webhook is retried; it is stored once). */
    waMessageId: text(),
    body: text(),
    mediaId: text(),
    mediaMime: text(),
    mediaFilename: text(),
    /** The media, kept once an agent first opens it. */
    fileId: uuid().references(() => files.id, restrict),
    latE6: integer(),
    lngE6: integer(),
    /** Outbound: the message log row (status, delivery, error); that log is partitioned. */
    channelMessageId: uuid(),
    sentBy: uuid().references(() => users.id, restrict),
    orderId: uuid().references((): AnyPgColumn => orders.id, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("whatsapp_messages_wa_message_id_uq").on(t.waMessageId),
    index("whatsapp_messages_conversation_idx").on(t.conversationId, t.createdAt),
    index("whatsapp_messages_branch_id_idx").on(t.branchId),
    index("whatsapp_messages_file_id_idx").on(t.fileId),
    index("whatsapp_messages_channel_message_id_idx").on(t.channelMessageId),
    index("whatsapp_messages_sent_by_idx").on(t.sentBy),
    index("whatsapp_messages_order_id_idx").on(t.orderId),
    check(
      "whatsapp_messages_direction_ck",
      sql`(${t.direction} = 'in') = (${t.waMessageId} is not null) and (${t.direction} = 'in' or ${t.sentBy} is not null or ${t.orderId} is not null or ${t.body} is not null)`,
    ),
    check("whatsapp_messages_location_ck", sql`(${t.latE6} is null) = (${t.lngE6} is null)`),
  ],
);

export const riderTripStatus = pgEnum("rider_trip_status", RIDER_TRIP_STATUSES);

/** ONL-28 (D-209): delivery orders a rider takes out together, in an optimised stop order. */
export const riderTrips = pgTable(
  "rider_trips",
  {
    id: id(),
    number: text().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    riderId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    status: riderTripStatus().notNull().default("planned"),
    /** Metres along the pinned stops when planned (null: none pinned). */
    plannedM: integer(),
    createdBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    handedOverAt: timestamptz(),
    handedOverBy: uuid().references(() => users.id, restrict),
    completedAt: timestamptz(),
    cancelledAt: timestamptz(),
    cancelReason: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("rider_trips_number_uq").on(t.number),
    index("rider_trips_branch_status_idx").on(t.branchId, t.status, t.createdAt),
    index("rider_trips_rider_idx").on(t.riderId, t.status),
    index("rider_trips_created_by_idx").on(t.createdBy),
    index("rider_trips_handed_over_by_idx").on(t.handedOverBy),
    check("rider_trips_planned_m_ck", sql`${t.plannedM} is null or ${t.plannedM} >= 0`),
    check(
      "rider_trips_cancel_ck",
      sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null and ${t.cancelReason} is not null)`,
    ),
    check(
      "rider_trips_handover_ck",
      sql`(${t.handedOverAt} is null) = (${t.handedOverBy} is null)`,
    ),
  ],
);

export const darkStoreStage = pgEnum("dark_store_stage", DARK_STORE_STAGES);

/** ONL-27 (D-209): a stage of an order that ran past its SLA, once per stage. Append-only. */
export const orderSlaBreaches = pgTable(
  "order_sla_breaches",
  {
    id: id(),
    orderId: uuid()
      .notNull()
      .references(() => orders.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    stage: darkStoreStage().notNull(),
    dueAt: timestamptz().notNull(),
    detectedAt: timestamptz().notNull(),
  },
  (t) => [
    unique("order_sla_breaches_stage_uq").on(t.orderId, t.stage),
    index("order_sla_breaches_branch_idx").on(t.branchId, t.dueAt),
  ],
);

export const maskedCallDirection = pgEnum("masked_call_direction", MASKED_CALL_DIRECTIONS);
export const maskedCallStatus = pgEnum("masked_call_status", MASKED_CALL_STATUSES);

/**
 * ONL-29 (D-210): calls between riders (or pickers) and customers through the shop's virtual
 * number. The numbers themselves are never stored here.
 */
export const maskedCalls = pgTable(
  "masked_calls",
  {
    id: id(),
    orderId: uuid()
      .notNull()
      .references(() => orders.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    direction: maskedCallDirection().notNull(),
    /** The staff member on the shop's side of the call. */
    staffId: uuid().references(() => users.id, restrict),
    status: maskedCallStatus().notNull().default("requested"),
    virtualNumber: text(),
    providerRef: text(),
    durationSeconds: integer(),
    failureReason: text(),
    requestedAt: timestamptz().notNull(),
    endedAt: timestamptz(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("masked_calls_order_idx").on(t.orderId, t.requestedAt),
    index("masked_calls_branch_id_idx").on(t.branchId),
    index("masked_calls_staff_idx").on(t.staffId, t.requestedAt),
    check(
      "masked_calls_duration_ck",
      sql`${t.durationSeconds} is null or ${t.durationSeconds} >= 0`,
    ),
  ],
);

export const substitutionProposalStatus = pgEnum(
  "substitution_proposal_status",
  SUBSTITUTION_PROPOSAL_STATUSES,
);

/**
 * APP-11 (D-265): a substitute the picker proposed for an order line, answered by the customer
 * in the app within `online.substitutionReplyMinutes`. An approved one counts as the customer's
 * agreement when the line is picked; unanswered, the order's own choice applies.
 */
export const substitutionProposals = pgTable(
  "substitution_proposals",
  {
    id: id(),
    orderId: uuid()
      .notNull()
      .references(() => orders.id, restrict),
    orderItemId: uuid()
      .notNull()
      .references(() => orderItems.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
    status: substitutionProposalStatus().notNull().default("pending"),
    proposedBy: uuid()
      .notNull()
      .references(() => users.id, restrict),
    expiresAt: timestamptz().notNull(),
    answeredAt: timestamptz(),
    createdAt: createdAt(),
  },
  (t) => [
    index("substitution_proposals_order_idx").on(t.orderId, t.createdAt),
    index("substitution_proposals_item_idx").on(t.orderItemId),
    index("substitution_proposals_branch_id_idx").on(t.branchId),
    index("substitution_proposals_variant_id_idx").on(t.variantId),
    index("substitution_proposals_proposed_by_idx").on(t.proposedBy),
    check("substitution_proposals_qty_ck", sql`${t.qtyMilli} > 0`),
    check(
      "substitution_proposals_answered_ck",
      sql`(${t.status} in ('approved', 'declined')) = (${t.answeredAt} is not null)`,
    ),
  ],
);
