/**
 * The change feed's queries (docs/08 §4, D-252): the safe horizon, and which entities changed
 * in a version range. Every pulled table carries `sync_version` from one global sequence; the
 * feed reads the versions, maps each changed row to what the till keeps (a catalog item, a
 * customer, a user …) and lets the service build those rows.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { stockLevels, syncHorizonSamples } from "../../db/schema";

/**
 * Records a horizon sample: the sequence's last value and the next transaction id. Run on its
 * own (not inside the caller's transaction), so the sample is committed before it is used.
 *
 * Why it is safe: `set_sync_version()` assigns the writing transaction its id before it takes
 * a version (0177), so every transaction holding a version ≤ `seq_value` already had an id below
 * `next_xid` when the sample was taken. Once the oldest running transaction (`xmin`) is at or
 * past `next_xid`, all of them have ended: no row at or below `seq_value` can appear later.
 */
export async function takeHorizonSample(database: DbOrTx): Promise<void> {
  await database.execute(sql`
    insert into sync_horizon_samples (seq_value, next_xid)
    select case when is_called then last_value else last_value - 1 end,
           pg_snapshot_xmax(pg_current_snapshot())::text::bigint
    from sync_version_seq`);
}

/** The highest version no running transaction can still add rows below (0 = none yet). */
export async function safeHorizon(database: DbOrTx): Promise<number> {
  const result = await database.execute<{ horizon: string | null }>(sql`
    select max(seq_value)::text as horizon
    from sync_horizon_samples
    where next_xid <= pg_snapshot_xmin(pg_current_snapshot())::text::bigint`);
  return Number(result.rows[0]?.horizon ?? 0);
}

/** Keeps the samples table small: the newest safe sample and the last ten minutes stay. */
export async function pruneHorizonSamples(database: DbOrTx): Promise<void> {
  await database.execute(sql`
    delete from ${syncHorizonSamples}
    where taken_at < now() - interval '10 minutes'
      and id < (select max(id) from ${syncHorizonSamples}
                where next_xid <= pg_snapshot_xmin(pg_current_snapshot())::text::bigint)`);
}

/**
 * What a changed row means to the till. `item` = a variant of the branch's catalog; `product`
 * = every variant of it; `customer`, `group` (its members), `user`, `role` (its holders),
 * `promotion`, `coupon`, `stock`; `meta` = branch-wide settings; `catalog` = the whole catalog
 * must be read again (a category, unit, brand, price group or setting changed).
 */
export type ChangeKind =
  | "item"
  | "product"
  | "customer"
  | "group"
  | "user"
  | "role"
  | "promotion"
  | "coupon"
  | "stock"
  | "meta"
  | "catalog";

export interface ChangeRow {
  readonly kind: ChangeKind;
  readonly key: string;
  readonly version: number;
}

/**
 * Changed rows with `since < version <= horizon`, oldest first, at most `limit + 1` (the extra
 * one tells there is more). Each table reads its own `*_sync_version_idx`.
 */
export async function changedRows(
  database: DbOrTx,
  options: {
    readonly branchId: string;
    readonly terminalId: string;
    readonly since: number;
    readonly horizon: number;
    readonly limit: number;
  },
): Promise<ChangeRow[]> {
  // The counter's own terminal row changes on every call (last seen): it is not in the feed;
  // its name and code come with `meta` from the full catalog read.
  const { branchId, since, horizon } = options;
  const take = options.limit + 1;
  const range = (table: string) =>
    sql.raw(`${table}.sync_version > ${since} and ${table}.sync_version <= ${horizon}`);
  const part = (kind: ChangeKind, keyExpr: string, table: string, extra?: ReturnType<typeof sql>) =>
    sql`(select ${kind}::text as kind, ${sql.raw(keyExpr)}::text as key, ${sql.raw(
      `${table}.sync_version`,
    )} as version from ${sql.raw(table)} where ${range(table)}${
      extra ? sql` and ${extra}` : sql``
    } order by ${sql.raw(`${table}.sync_version`)} limit ${take})`;
  if (!Number.isSafeInteger(since) || !Number.isSafeInteger(horizon)) {
    throw new RangeError("since and horizon must be integers");
  }
  const parts = [
    part("item", "variants.id", "variants"),
    part("product", "products.id", "products"),
    part("item", "barcodes.variant_id", "barcodes"),
    part("item", "variant_packs.variant_id", "variant_packs"),
    part(
      "item",
      "variant_branch.variant_id",
      "variant_branch",
      sql`variant_branch.branch_id = ${branchId}`,
    ),
    part("item", "price_tiers.variant_id", "price_tiers"),
    part("item", "government_prices.variant_id", "government_prices"),
    part(
      "item",
      "purchase_limits.variant_id",
      "purchase_limits",
      sql`(purchase_limits.branch_id is null or purchase_limits.branch_id = ${branchId})`,
    ),
    part("item", "bundle_components.bundle_variant_id", "bundle_components"),
    part("catalog", "categories.id", "categories"),
    part("catalog", "brands.id", "brands"),
    part("catalog", "units.id", "units"),
    part("catalog", "price_groups.id", "price_groups"),
    part("catalog", "price_group_prices.variant_id", "price_group_prices"),
    part("promotion", "promotions.id", "promotions"),
    part("coupon", "coupons.code", "coupons"),
    part("customer", "customers.id", "customers"),
    part("customer", "customer_points.customer_id", "customer_points"),
    part("customer", "customer_store_credit.customer_id", "customer_store_credit"),
    part("customer", "credit_accounts.customer_id", "credit_accounts"),
    part("group", "customer_groups.id", "customer_groups"),
    part("user", "users.id", "users", sql`users.type = 'staff'`),
    part("role", "roles.id", "roles"),
    part(
      "stock",
      "stock_levels.variant_id",
      "stock_levels",
      sql`stock_levels.branch_id = ${branchId}`,
    ),
    part(
      "meta",
      "settings.key",
      "settings",
      sql`(settings.branch_id is null or settings.branch_id = ${branchId})`,
    ),
    part("meta", "business.id", "business"),
    part("meta", "branches.id", "branches", sql`branches.id = ${branchId}`),
  ];
  const union = sql.join(parts, sql` union all `);
  const result = await database.execute<{ kind: ChangeKind; key: string; version: string }>(
    sql`select kind, key, version from (${union}) changes order by version, kind, key limit ${take}`,
  );
  return result.rows.map((row) => ({ kind: row.kind, key: row.key, version: Number(row.version) }));
}

/** The highest version below the horizon (the first full sync ends here). */
export async function variantsOfProducts(
  database: DbOrTx,
  productIds: readonly string[],
): Promise<string[]> {
  if (productIds.length === 0) return [];
  const result = await database.execute<{ id: string }>(
    sql`select id from variants where product_id in (${sql.join(
      productIds.map((id) => sql`${id}`),
      sql`, `,
    )})`,
  );
  return result.rows.map((row) => row.id);
}

export async function customersOfGroups(
  database: DbOrTx,
  groupIds: readonly string[],
): Promise<string[]> {
  if (groupIds.length === 0) return [];
  const result = await database.execute<{ id: string }>(
    sql`select id from customers where group_id in (${sql.join(
      groupIds.map((id) => sql`${id}`),
      sql`, `,
    )})`,
  );
  return result.rows.map((row) => row.id);
}

export async function usersOfRoles(
  database: DbOrTx,
  roleIds: readonly string[],
): Promise<string[]> {
  if (roleIds.length === 0) return [];
  const result = await database.execute<{ id: string }>(
    sql`select distinct user_id::text as id from user_roles where role_id in (${sql.join(
      roleIds.map((id) => sql`${id}`),
      sql`, `,
    )})`,
  );
  return result.rows.map((row) => row.id);
}

/** Staff of the branch (owners work at every branch) with what the till needs of them. */
export async function staffRows(database: DbOrTx, userIds: readonly string[], branchId: string) {
  if (userIds.length === 0) return [];
  const result = await database.execute<{
    id: string;
    name: string;
    username: string | null;
    is_active: boolean;
    pin_hash: string | null;
    card_hash: string | null;
    sync_version: string;
    at_branch: boolean;
  }>(sql`
    select u.id, u.name, u.username, u.is_active, u.pin_hash, u.card_hash, u.sync_version::text,
      (exists (select 1 from user_branches ub where ub.user_id = u.id and ub.branch_id = ${branchId})
        or exists (select 1 from user_roles ur join roles r on r.id = ur.role_id
                   where ur.user_id = u.id and r.key = 'owner' and r.is_active)) as at_branch
    from users u
    where u.type = 'staff' and u.id in (${sql.join(
      userIds.map((id) => sql`${id}`),
      sql`, `,
    )})`);
  return result.rows;
}

/** Every staff member who works at the branch (a full sync starts from them). */
export async function staffIdsOfBranch(database: DbOrTx, branchId: string): Promise<string[]> {
  const result = await database.execute<{ id: string }>(sql`
    select u.id from users u
    where u.type = 'staff' and u.is_active and (
      exists (select 1 from user_branches ub where ub.user_id = u.id and ub.branch_id = ${branchId})
      or exists (select 1 from user_roles ur join roles r on r.id = ur.role_id
                 where ur.user_id = u.id and r.key = 'owner' and r.is_active))`);
  return result.rows.map((row) => row.id);
}

export async function stockOf(database: DbOrTx, branchId: string, variantIds: readonly string[]) {
  if (variantIds.length === 0) return [];
  const rows = await database
    .select({
      variantId: stockLevels.variantId,
      onHandMilli: sql<string>`sum(${stockLevels.qtyMilli})::text`,
      version: sql<string>`max(${stockLevels.syncVersion})::text`,
    })
    .from(stockLevels)
    .where(and(eq(stockLevels.branchId, branchId), inArray(stockLevels.variantId, [...variantIds])))
    .groupBy(stockLevels.variantId);
  return rows.map((row) => ({
    variantId: row.variantId,
    onHandMilli: Number(row.onHandMilli),
    version: Number(row.version),
  }));
}

/** Customers as the till keeps them (CUS-12: the phone is opened by the service). */
export async function customerIdsPage(
  database: DbOrTx,
  after: string | null,
  limit: number,
): Promise<string[]> {
  const result = await database.execute<{ id: string }>(
    after
      ? sql`select id from customers where id > ${after} order by id limit ${limit}`
      : sql`select id from customers order by id limit ${limit}`,
  );
  return result.rows.map((row) => row.id);
}

/** Variant ids of the catalog in id order, for the paged full catalog read. */
export async function variantIdsPage(
  database: DbOrTx,
  after: string | null,
  limit: number,
): Promise<string[]> {
  const result = await database.execute<{ id: string }>(
    after
      ? sql`select id from variants where id > ${after} order by id limit ${limit}`
      : sql`select id from variants order by id limit ${limit}`,
  );
  return result.rows.map((row) => row.id);
}

export async function couponRows(database: DbOrTx, codes: readonly string[]) {
  if (codes.length === 0) return [];
  const result = await database.execute<{
    code: string;
    customer_id: string | null;
    max_uses_per_customer: number | null;
    live: boolean;
    sync_version: string;
  }>(sql`
    select code, customer_id, max_uses_per_customer, sync_version::text,
      (is_active and (valid_to is null or valid_to > now())
        and (max_uses is null or used_count < max_uses)) as live
    from coupons where code in (${sql.join(
      codes.map((code) => sql`${code}`),
      sql`, `,
    )})`);
  return result.rows;
}

/** Live coupon codes (first full sync). */
export async function liveCouponCodes(database: DbOrTx): Promise<string[]> {
  const result = await database.execute<{ code: string }>(sql`
    select code from coupons
    where is_active and (valid_to is null or valid_to > now())
      and (max_uses is null or used_count < max_uses)`);
  return result.rows.map((row) => row.code);
}
