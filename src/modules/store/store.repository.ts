import type { GeoPoint, SubstitutionPreference } from "@supershop/shared";
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../db/client";
import {
  cartItems,
  carts,
  deliverySlots,
  deliveryZones,
  orderEvents,
  orderItems,
  orders,
  promotions,
  users,
} from "../../db/schema";
import { likePattern } from "../../lib/pagination";

export async function activeBranches(database: DbOrTx) {
  const result = await database.execute<{
    id: string;
    code: string;
    name: string;
    address: string | null;
    phone: string | null;
    location: GeoPoint | null;
    zones: number;
  }>(sql`
    select b.id, b.code, b.name, b.address, b.phone, b.location,
      (select count(*) from delivery_zones z where z.branch_id = b.id and z.is_active)::int as zones
    from branches b where b.is_active order by b.code`);
  return result.rows;
}

export function zonesOf(database: DbOrTx, branchIds: readonly string[]) {
  if (branchIds.length === 0) return Promise.resolve([]);
  return database
    .select()
    .from(deliveryZones)
    .where(and(inArray(deliveryZones.branchId, [...branchIds]), eq(deliveryZones.isActive, true)))
    .orderBy(asc(deliveryZones.sortOrder), asc(deliveryZones.name));
}

export async function findZone(database: DbOrTx, id: string) {
  const [row] = await database.select().from(deliveryZones).where(eq(deliveryZones.id, id));
  return row;
}

export function slotsOf(database: DbOrTx, branchId: string) {
  return database
    .select()
    .from(deliverySlots)
    .where(and(eq(deliverySlots.branchId, branchId), eq(deliverySlots.isActive, true)))
    .orderBy(asc(deliverySlots.weekday), asc(deliverySlots.startTime));
}

export async function findSlot(database: DbOrTx, id: string) {
  const [row] = await database.select().from(deliverySlots).where(eq(deliverySlots.id, id));
  return row;
}

/** Orders already booked into each slot and date (cancelled ones free their place). */
export async function slotBookings(
  database: DbOrTx,
  branchId: string,
  from: string,
  to: string,
): Promise<Map<string, number>> {
  const result = await database.execute<{ slot_id: string; slot_date: string; n: number }>(sql`
    select slot_id, slot_date::text, count(*)::int as n from orders
    where branch_id = ${branchId} and slot_id is not null and status <> 'cancelled'
      and slot_date between ${from}::date and ${to}::date
    group by slot_id, slot_date`);
  return new Map(result.rows.map((row) => [`${row.slot_id}@${row.slot_date}`, row.n]));
}

/** Locks a slot row so two checkouts cannot take its last place together. */
export async function lockSlot(tx: Tx, id: string): Promise<void> {
  await tx.execute(sql`select 1 from delivery_slots where id = ${id} for update`);
}

/** What open online orders hold of each SKU at the branch (not yet a sale). */
export async function reservedQty(
  database: DbOrTx,
  branchId: string,
  variantIds: readonly string[],
): Promise<Map<string, number>> {
  if (variantIds.length === 0) return new Map();
  const result = await database.execute<{ variant_id: string; qty: string }>(sql`
    select i.variant_id, sum(i.qty_milli)::text as qty
    from order_items i join orders o on o.id = i.order_id
    where o.branch_id = ${branchId} and o.sale_id is null
      and o.status in ('placed', 'confirmed', 'picking')
      and i.variant_id in (${sql.join(
        variantIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
    group by i.variant_id`);
  return new Map(result.rows.map((row) => [row.variant_id, Number(row.qty)]));
}

// ---------------------------------------------------------------------------------------------
// Catalog

export type StoreProductRow = {
  product_id: string;
  slug: string;
  name: string;
  description: string | null;
  category_id: string;
  category_name: string;
  brand_id: string | null;
  brand_name: string | null;
  restricted_class: string | null;
  created_at: string;
  default_variant_id: string;
  variant_count: number;
  image_key: string | null;
};

/** Products shown online (active, `is_online`), in a category tree and/or matching a search. */
export async function onlineProducts(
  database: DbOrTx,
  filters: {
    branchId: string;
    categoryIds?: readonly string[] | undefined;
    q?: string | undefined;
    slug?: string | undefined;
    productIds?: readonly string[] | undefined;
    sort: "name" | "price" | "-price" | "newest";
  },
  page: { limit: number; offset: number },
): Promise<{ rows: StoreProductRow[]; total: number }> {
  const conditions: SQL[] = [sql`p.is_online`, sql`p.status = 'active'`];
  if (filters.slug) conditions.push(sql`p.slug = ${filters.slug}`);
  if (filters.productIds) {
    if (filters.productIds.length === 0) return { rows: [], total: 0 };
    conditions.push(
      sql`p.id in (${sql.join(
        filters.productIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`,
    );
  }
  if (filters.categoryIds) {
    if (filters.categoryIds.length === 0) return { rows: [], total: 0 };
    conditions.push(
      sql`p.category_id in (${sql.join(
        filters.categoryIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`,
    );
  }
  if (filters.q) {
    const pattern = likePattern(filters.q);
    // 8.5 (D-242): trigram-indexed lookups unioned into one id list, not an OR read row by row.
    conditions.push(sql`p.id in (
      select p2.id from products p2 where p2.name ilike ${pattern}
      union select a.product_id from product_aliases a where a.alias ilike ${pattern}
      union select v2.product_id from variants v2 where v2.status = 'active'
        and (v2.name ilike ${pattern} or v2.sku ilike ${pattern}))`);
  }
  // A product shows only where its default SKU is active and listed at the branch.
  conditions.push(sql`dv.id is not null and dv.status = 'active'
    and coalesce(vb.is_listed, true)`);
  const where = sql.join(conditions, sql` and `);
  const order =
    filters.sort === "newest"
      ? sql`p.created_at desc, p.id`
      : filters.sort === "price"
        ? sql`coalesce(vb.price_paisa, dv.price_paisa), p.name, p.id`
        : filters.sort === "-price"
          ? sql`coalesce(vb.price_paisa, dv.price_paisa) desc, p.name, p.id`
          : sql`p.name, p.id`;
  const result = await database.execute<StoreProductRow & { total: number }>(sql`
    select p.id as product_id, p.slug, p.name, p.description, c.id as category_id,
      c.name as category_name, br.id as brand_id, br.name as brand_name,
      p.restricted_class::text as restricted_class, p.created_at::text as created_at,
      dv.id as default_variant_id,
      (select count(*) from variants v3 where v3.product_id = p.id and v3.status = 'active')::int
        as variant_count,
      (select f.storage_key from product_images pi join files f on f.id = pi.file_id
        where pi.product_id = p.id and f.visibility = 'public'
        order by pi.sort_order, pi.id limit 1) as image_key,
      count(*) over ()::int as total
    from products p
    join categories c on c.id = p.category_id
    left join brands br on br.id = p.brand_id
    left join variants dv on dv.product_id = p.id and dv.is_default
    left join variant_branch vb on vb.variant_id = dv.id and vb.branch_id = ${filters.branchId}
    where ${where}
    order by ${order}
    limit ${page.limit} offset ${page.offset}`);
  return { rows: result.rows, total: result.rows[0]?.total ?? 0 };
}

export async function productImageKeys(database: DbOrTx, productId: string): Promise<string[]> {
  const result = await database.execute<{ storage_key: string }>(sql`
    select f.storage_key from product_images pi join files f on f.id = pi.file_id
    where pi.product_id = ${productId} and f.visibility = 'public'
    order by pi.sort_order, pi.id`);
  return result.rows.map((row) => row.storage_key);
}

export async function activeVariantsOf(database: DbOrTx, productId: string): Promise<string[]> {
  const result = await database.execute<{ id: string }>(sql`
    select id from variants where product_id = ${productId} and status = 'active'
    order by is_default desc, sort_order, name`);
  return result.rows.map((row) => row.id);
}

export async function variantFacts(database: DbOrTx, variantIds: readonly string[]) {
  if (variantIds.length === 0) {
    return new Map<
      string,
      {
        attributes: Record<string, string>;
        isOnline: boolean;
        productId: string;
        slug: string;
        productName: string;
        restrictedClass: string | null;
        imageKey: string | null;
        saleType: string;
        courierSafe: boolean;
        courierHazards: string[];
        storageCondition: string | null;
      }
    >();
  }
  const result = await database.execute<{
    id: string;
    attributes: Record<string, string>;
    is_online: boolean;
    product_id: string;
    slug: string;
    product_name: string;
    restricted_class: string | null;
    image_key: string | null;
    sale_type: string;
    courier_safe: boolean;
    courier_hazards: string[];
    storage_condition: string | null;
  }>(sql`
    select v.id, v.attributes, p.sale_type::text as sale_type, p.is_online and p.status = 'active' and v.status = 'active' as is_online,
      p.id as product_id, p.slug, p.name as product_name,
      p.restricted_class::text as restricted_class, p.courier_safe, p.courier_hazards, p.storage_condition::text as storage_condition,
      (select f.storage_key from product_images pi join files f on f.id = pi.file_id
        where pi.product_id = p.id and f.visibility = 'public'
        order by pi.sort_order, pi.id limit 1) as image_key
    from variants v join products p on p.id = v.product_id
    where v.id in (${sql.join(
      variantIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})`);
  return new Map(
    result.rows.map((row) => [
      row.id,
      {
        attributes: row.attributes,
        isOnline: row.is_online,
        productId: row.product_id,
        slug: row.slug,
        productName: row.product_name,
        restrictedClass: row.restricted_class,
        imageKey: row.image_key,
        saleType: row.sale_type,
        courierSafe: row.courier_safe,
        courierHazards: row.courier_hazards,
        storageCondition: row.storage_condition,
      },
    ]),
  );
}

export async function onlineCategories(database: DbOrTx) {
  const result = await database.execute<{
    id: string;
    parent_id: string | null;
    name: string;
    image_key: string | null;
    direct: number;
  }>(sql`
    select c.id, c.parent_id, c.name,
      (select f.storage_key from files f where f.id = c.image_file_id and f.visibility = 'public')
        as image_key,
      (select count(*) from products p where p.category_id = c.id and p.is_online
        and p.status = 'active')::int as direct
    from categories c where c.is_active
    order by c.sort_order, c.name`);
  return result.rows;
}

// ---------------------------------------------------------------------------------------------
// Customers' carts and orders

export async function customerIdOfUser(database: DbOrTx, userId: string): Promise<string | null> {
  const [row] = await database
    .select({ customerId: users.customerId })
    .from(users)
    .where(eq(users.id, userId));
  return row?.customerId ?? null;
}

export async function findCart(database: DbOrTx, customerId: string) {
  const [cart] = await database.select().from(carts).where(eq(carts.customerId, customerId));
  if (!cart) return null;
  const lines = await database
    .select()
    .from(cartItems)
    .where(eq(cartItems.cartId, cart.id))
    .orderBy(asc(cartItems.createdAt));
  return { cart, lines };
}

export async function replaceCart(
  tx: Tx,
  input: {
    customerId: string;
    branchId: string;
    lines: readonly {
      variantId: string;
      qtyMilli: number;
      substitution?: SubstitutionPreference | undefined;
    }[];
    newId: () => string;
    expiresAt: Date;
  },
): Promise<void> {
  const now = new Date();
  const [existing] = await tx
    .select()
    .from(carts)
    .where(eq(carts.customerId, input.customerId))
    .for("update");
  const cartId = existing?.id ?? input.newId();
  if (existing) {
    await tx
      .update(carts)
      .set({ branchId: input.branchId, updatedAt: now, expiresAt: input.expiresAt })
      .where(eq(carts.id, cartId));
    await tx.delete(cartItems).where(eq(cartItems.cartId, cartId));
  } else {
    await tx.insert(carts).values({
      id: cartId,
      customerId: input.customerId,
      branchId: input.branchId,
      expiresAt: input.expiresAt,
    });
  }
  if (input.lines.length > 0) {
    await tx.insert(cartItems).values(
      input.lines.map((line) => ({
        id: input.newId(),
        cartId,
        variantId: line.variantId,
        qtyMilli: line.qtyMilli,
        substitution: line.substitution ?? null,
      })),
    );
  }
}

export async function clearCart(tx: Tx, customerId: string): Promise<void> {
  await tx.delete(carts).where(eq(carts.customerId, customerId));
}

export async function findOrder(database: DbOrTx, id: string) {
  const [order] = await database.select().from(orders).where(eq(orders.id, id));
  if (!order) return null;
  const items = await database
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, id))
    .orderBy(asc(orderItems.lineNo));
  return { order, items };
}

export async function insertOrder(
  tx: Tx,
  order: typeof orders.$inferInsert,
  items: readonly (typeof orderItems.$inferInsert)[],
  event: typeof orderEvents.$inferInsert,
): Promise<void> {
  await tx.insert(orders).values(order);
  await tx.insert(orderItems).values([...items]);
  await tx.insert(orderEvents).values(event);
}

export async function ordersOfCustomer(
  database: DbOrTx,
  customerId: string,
  page: { limit: number; offset: number },
): Promise<{ ids: string[]; total: number }> {
  const rows = await database
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.customerId, customerId))
    .orderBy(sql`${orders.placedAt} desc`, sql`${orders.id} desc`)
    .limit(page.limit)
    .offset(page.offset);
  const total = await database.$count(orders, eq(orders.customerId, customerId));
  return { ids: rows.map((row) => row.id), total };
}

/** APP-02 (D-262): the shopper-facing descriptions of promotions. */
export async function promotionDescriptions(database: DbOrTx, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, string>();
  const rows = await database
    .select({ id: promotions.id, description: promotions.description })
    .from(promotions)
    .where(inArray(promotions.id, [...ids]));
  return new Map(rows.flatMap((row) => (row.description ? [[row.id, row.description]] : [])));
}

/** APP-01 (D-263): the customer's sign-in shows the name they chose. */
export async function renameUser(tx: Tx, userId: string, name: string): Promise<void> {
  await tx.update(users).set({ name, updatedAt: new Date() }).where(eq(users.id, userId));
}
