/**
 * B2B and field sales (B2B-01…08, task 7.11, D-173): business customers with buyers, addresses
 * and terms; contract price lists; quotations → sales orders → delivery challans, each challan
 * raising its tax invoice (a `sales` row, channel b2b, on the company's credit account); beats
 * and field visits.
 */
import {
  BUSINESS_CUSTOMER_STATUSES,
  BUYER_ROLES,
  CHALLAN_STATUSES,
  QUOTE_STATUSES,
  SALES_ORDER_STATUSES,
  VISIT_OUTCOMES,
  type BeatWeekday,
  type GeoPoint,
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
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { variants } from "./catalog";
import {
  createdAt,
  id,
  milliColumn,
  paisaColumn,
  restrict,
  timestamptz,
  updatedAt,
} from "./columns";
import { customerPayments } from "./credit";
import { customers } from "./customers";
import { branches } from "./org";
import { sales } from "./sales";
import { users } from "./users";

export const businessCustomerStatus = pgEnum(
  "business_customer_status",
  BUSINESS_CUSTOMER_STATUSES,
);
export const buyerRole = pgEnum("buyer_role", BUYER_ROLES);
export const quoteStatus = pgEnum("quote_status", QUOTE_STATUSES);
export const salesOrderStatus = pgEnum("sales_order_status", SALES_ORDER_STATUSES);
export const salesOrderSource = pgEnum("sales_order_source", ["staff", "portal", "field", "quote"]);
export const challanStatus = pgEnum("challan_status", CHALLAN_STATUSES);
export const visitOutcome = pgEnum("visit_outcome", VISIT_OUTCOMES);

export const priceLists = pgTable(
  "price_lists",
  {
    id: id(),
    name: text().notNull(),
    validFrom: date({ mode: "string" }),
    validTo: date({ mode: "string" }),
    isActive: boolean().notNull().default(true),
    notes: text(),
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("price_lists_name_uq").on(sql`lower(${t.name})`),
    index("price_lists_created_by_idx").on(t.createdBy),
    check(
      "price_lists_dates_ck",
      sql`${t.validFrom} is null or ${t.validTo} is null or ${t.validTo} >= ${t.validFrom}`,
    ),
  ],
);

export const priceListItems = pgTable(
  "price_list_items",
  {
    id: id(),
    priceListId: uuid()
      .notNull()
      .references(() => priceLists.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    minQtyMilli: milliColumn().notNull().default(0),
    pricePaisa: paisaColumn().notNull(),
  },
  (t) => [
    uniqueIndex("price_list_items_break_uq").on(t.priceListId, t.variantId, t.minQtyMilli),
    index("price_list_items_variant_id_idx").on(t.variantId),
    check("price_list_items_ck", sql`${t.minQtyMilli} >= 0 and ${t.pricePaisa} >= 0`),
  ],
);

/** A customer set up for business trade (one row per customer; the customer id is the key). */
export const businessCustomers = pgTable(
  "business_customers",
  {
    customerId: uuid()
      .primaryKey()
      .references(() => customers.id, restrict),
    legalName: text().notNull(),
    bin: text(),
    tin: text(),
    tradeLicenceNo: text(),
    tradeLicenceExpiresOn: date({ mode: "string" }),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    salesRepId: uuid().references(() => users.id, restrict),
    priceListId: uuid().references(() => priceLists.id, restrict),
    paymentTermsDays: integer().notNull().default(0),
    minOrderPaisa: paisaColumn().notNull().default(0),
    deliveryChargePaisa: paisaColumn().notNull().default(0),
    freeDeliveryFromPaisa: paisaColumn(),
    deliveryWeekdays: jsonb().$type<BeatWeekday[]>().notNull().default([]),
    status: businessCustomerStatus().notNull().default("active"),
    notes: text(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("business_customers_branch_idx").on(t.branchId, t.status),
    index("business_customers_sales_rep_idx").on(t.salesRepId),
    index("business_customers_price_list_id_idx").on(t.priceListId),
    index("business_customers_created_by_idx").on(t.createdBy),
    index("business_customers_updated_by_idx").on(t.updatedBy),
    check(
      "business_customers_terms_ck",
      sql`${t.paymentTermsDays} between 0 and 365 and ${t.minOrderPaisa} >= 0 and ${t.deliveryChargePaisa} >= 0 and (${t.freeDeliveryFromPaisa} is null or ${t.freeDeliveryFromPaisa} >= 0)`,
    ),
    check("business_customers_bin_ck", sql`${t.bin} is null or ${t.bin} ~ '^[0-9]{9}([0-9]{4})?$'`),
  ],
);

export const businessAddresses = pgTable(
  "business_addresses",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => businessCustomers.customerId, restrict),
    label: text().notNull(),
    address: jsonb().$type<Record<string, unknown>>().notNull(),
    contactName: text(),
    contactPhone: text(),
    isDefault: boolean().notNull().default(false),
    /** Addresses taken off the company stay for the documents that name them. */
    isActive: boolean().notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    index("business_addresses_customer_idx").on(t.customerId),
    uniqueIndex("business_addresses_default_uq")
      .on(t.customerId)
      .where(sql`${t.isDefault} and ${t.isActive}`),
  ],
);

/** A person who orders for the company in the portal; signs in as their own user. */
export const businessBuyers = pgTable(
  "business_buyers",
  {
    id: id(),
    customerId: uuid()
      .notNull()
      .references(() => businessCustomers.customerId, restrict),
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    name: text().notNull(),
    phone: text().notNull(),
    email: text(),
    role: buyerRole().notNull().default("buyer"),
    isActive: boolean().notNull().default(true),
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("business_buyers_user_uq").on(t.userId),
    uniqueIndex("business_buyers_phone_uq")
      .on(t.phone)
      .where(sql`${t.isActive}`),
    index("business_buyers_customer_idx").on(t.customerId),
    index("business_buyers_created_by_idx").on(t.createdBy),
    check("business_buyers_phone_ck", sql`${t.phone} ~ '^01[3-9][0-9]{8}$'`),
  ],
);

export const quotes = pgTable(
  "quotes",
  {
    id: id(),
    number: text().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    customerId: uuid()
      .notNull()
      .references(() => businessCustomers.customerId, restrict),
    addressId: uuid().references(() => businessAddresses.id, restrict),
    status: quoteStatus().notNull().default("draft"),
    validUntil: date({ mode: "string" }).notNull(),
    notes: text(),
    subtotalPaisa: paisaColumn().notNull(),
    belowListPaisa: paisaColumn().notNull().default(0),
    totalPaisa: paisaColumn().notNull(),
    needsApproval: boolean().notNull().default(false),
    approvedBy: uuid().references(() => users.id, restrict),
    approvedAt: timestamptz(),
    rejectedReason: text(),
    salesOrderId: uuid().references((): AnyPgColumn => salesOrders.id, restrict),
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("quotes_number_uq").on(t.number),
    index("quotes_branch_idx").on(t.branchId, t.createdAt),
    index("quotes_customer_idx").on(t.customerId, t.createdAt),
    index("quotes_status_idx").on(t.status, t.validUntil),
    index("quotes_address_id_idx").on(t.addressId),
    index("quotes_approved_by_idx").on(t.approvedBy),
    index("quotes_sales_order_id_idx").on(t.salesOrderId),
    index("quotes_created_by_idx").on(t.createdBy),
    check(
      "quotes_amounts_ck",
      sql`${t.subtotalPaisa} >= 0 and ${t.totalPaisa} >= 0 and ${t.belowListPaisa} >= 0`,
    ),
  ],
);

const docLineColumns = () => ({
  id: id(),
  lineNo: integer().notNull(),
  variantId: uuid()
    .notNull()
    .references(() => variants.id, restrict),
  qtyMilli: milliColumn().notNull(),
  listUnitPricePaisa: paisaColumn().notNull(),
  unitPricePaisa: paisaColumn().notNull(),
  lineTotalPaisa: paisaColumn().notNull(),
  vatRateBp: integer().notNull(),
  note: text(),
});

export const quoteItems = pgTable(
  "quote_items",
  {
    quoteId: uuid()
      .notNull()
      .references(() => quotes.id, restrict),
    ...docLineColumns(),
  },
  (t) => [
    uniqueIndex("quote_items_line_uq").on(t.quoteId, t.lineNo),
    index("quote_items_variant_id_idx").on(t.variantId),
    check(
      "quote_items_ck",
      sql`${t.qtyMilli} > 0 and ${t.unitPricePaisa} >= 0 and ${t.listUnitPricePaisa} >= 0 and ${t.lineTotalPaisa} >= 0`,
    ),
  ],
);

export const salesOrders = pgTable(
  "sales_orders",
  {
    id: id(),
    number: text().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    customerId: uuid()
      .notNull()
      .references(() => businessCustomers.customerId, restrict),
    addressId: uuid().references(() => businessAddresses.id, restrict),
    status: salesOrderStatus().notNull().default("draft"),
    source: salesOrderSource().notNull().default("staff"),
    quoteId: uuid().references(() => quotes.id, restrict),
    requestedDate: date({ mode: "string" }),
    customerRef: text(),
    notes: text(),
    subtotalPaisa: paisaColumn().notNull(),
    totalPaisa: paisaColumn().notNull(),
    salesRepId: uuid().references(() => users.id, restrict),
    createdBy: uuid().references(() => users.id, restrict),
    confirmedBy: uuid().references(() => users.id, restrict),
    confirmedAt: timestamptz(),
    closedAt: timestamptz(),
    cancelledAt: timestamptz(),
    cancelReason: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("sales_orders_number_uq").on(t.number),
    uniqueIndex("sales_orders_quote_uq")
      .on(t.quoteId)
      .where(sql`${t.quoteId} is not null`),
    index("sales_orders_branch_idx").on(t.branchId, t.createdAt),
    index("sales_orders_customer_idx").on(t.customerId, t.createdAt),
    index("sales_orders_status_idx").on(t.status),
    index("sales_orders_address_id_idx").on(t.addressId),
    index("sales_orders_sales_rep_id_idx").on(t.salesRepId),
    index("sales_orders_created_by_idx").on(t.createdBy),
    index("sales_orders_confirmed_by_idx").on(t.confirmedBy),
    check("sales_orders_amounts_ck", sql`${t.subtotalPaisa} >= 0 and ${t.totalPaisa} >= 0`),
    check(
      "sales_orders_cancel_ck",
      sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null)`,
    ),
  ],
);

export const salesOrderItems = pgTable(
  "sales_order_items",
  {
    salesOrderId: uuid()
      .notNull()
      .references(() => salesOrders.id, restrict),
    ...docLineColumns(),
    deliveredMilli: milliColumn().notNull().default(0),
  },
  (t) => [
    uniqueIndex("sales_order_items_line_uq").on(t.salesOrderId, t.lineNo),
    uniqueIndex("sales_order_items_variant_uq").on(t.salesOrderId, t.variantId),
    index("sales_order_items_variant_id_idx").on(t.variantId),
    check(
      "sales_order_items_ck",
      sql`${t.qtyMilli} > 0 and ${t.deliveredMilli} >= 0 and ${t.deliveredMilli} <= ${t.qtyMilli} and ${t.unitPricePaisa} >= 0 and ${t.lineTotalPaisa} >= 0`,
    ),
  ],
);

export const challans = pgTable(
  "challans",
  {
    id: id(),
    number: text().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    customerId: uuid()
      .notNull()
      .references(() => businessCustomers.customerId, restrict),
    salesOrderId: uuid()
      .notNull()
      .references(() => salesOrders.id, restrict),
    status: challanStatus().notNull().default("issued"),
    addressId: uuid().references(() => businessAddresses.id, restrict),
    saleId: uuid().notNull(),
    saleSoldAt: timestamptz().notNull(),
    deliveryChargePaisa: paisaColumn().notNull().default(0),
    vehicleNo: text(),
    driverName: text(),
    driverPhone: text(),
    notes: text(),
    issuedBy: uuid().references(() => users.id, restrict),
    issuedAt: timestamptz().notNull(),
    deliveredAt: timestamptz(),
    receivedBy: text(),
    deliveredLocation: jsonb().$type<GeoPoint>(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("challans_number_uq").on(t.number),
    uniqueIndex("challans_sale_uq").on(t.saleId),
    index("challans_branch_idx").on(t.branchId, t.issuedAt),
    index("challans_customer_idx").on(t.customerId, t.issuedAt),
    index("challans_sales_order_idx").on(t.salesOrderId),
    index("challans_address_id_idx").on(t.addressId),
    index("challans_issued_by_idx").on(t.issuedBy),
    foreignKey({
      name: "challans_sale_fk",
      columns: [t.saleId, t.saleSoldAt],
      foreignColumns: [sales.id, sales.soldAt],
    })
      .onDelete("restrict")
      .onUpdate("restrict"),
    check(
      "challans_delivered_ck",
      sql`(${t.status} = 'delivered') = (${t.deliveredAt} is not null)`,
    ),
  ],
);

export const challanItems = pgTable(
  "challan_items",
  {
    id: id(),
    challanId: uuid()
      .notNull()
      .references(() => challans.id, restrict),
    salesOrderItemId: uuid()
      .notNull()
      .references(() => salesOrderItems.id, restrict),
    variantId: uuid()
      .notNull()
      .references(() => variants.id, restrict),
    qtyMilli: milliColumn().notNull(),
    unitPricePaisa: paisaColumn().notNull(),
    lineTotalPaisa: paisaColumn().notNull(),
  },
  (t) => [
    uniqueIndex("challan_items_line_uq").on(t.challanId, t.salesOrderItemId),
    index("challan_items_sales_order_item_id_idx").on(t.salesOrderItemId),
    index("challan_items_variant_id_idx").on(t.variantId),
    check("challan_items_ck", sql`${t.qtyMilli} > 0 and ${t.lineTotalPaisa} >= 0`),
  ],
);

export const beats = pgTable(
  "beats",
  {
    id: id(),
    name: text().notNull(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    salesRepId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    weekdays: jsonb().$type<BeatWeekday[]>().notNull(),
    isActive: boolean().notNull().default(true),
    createdBy: uuid().references(() => users.id, restrict),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("beats_name_uq").on(t.branchId, sql`lower(${t.name})`),
    index("beats_sales_rep_idx").on(t.salesRepId),
    index("beats_created_by_idx").on(t.createdBy),
  ],
);

export const beatCustomers = pgTable(
  "beat_customers",
  {
    beatId: uuid()
      .notNull()
      .references(() => beats.id, restrict),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    position: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.beatId, t.customerId] }),
    index("beat_customers_customer_id_idx").on(t.customerId),
  ],
);

/** The field log (append-only by convention: a visit is recorded once). */
export const beatVisits = pgTable(
  "beat_visits",
  {
    id: id(),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    salesRepId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    customerId: uuid()
      .notNull()
      .references(() => customers.id, restrict),
    beatId: uuid().references(() => beats.id, restrict),
    outcome: visitOutcome().notNull(),
    location: jsonb().$type<GeoPoint>(),
    note: text(),
    salesOrderId: uuid().references(() => salesOrders.id, restrict),
    paymentId: uuid().references(() => customerPayments.id, restrict),
    businessDate: date({ mode: "string" }).notNull(),
    visitedAt: timestamptz().notNull(),
  },
  (t) => [
    index("beat_visits_rep_idx").on(t.salesRepId, t.businessDate),
    index("beat_visits_customer_idx").on(t.customerId, t.visitedAt),
    index("beat_visits_branch_idx").on(t.branchId, t.businessDate),
    index("beat_visits_beat_id_idx").on(t.beatId),
    index("beat_visits_sales_order_id_idx").on(t.salesOrderId),
    index("beat_visits_payment_id_idx").on(t.paymentId),
  ],
);
