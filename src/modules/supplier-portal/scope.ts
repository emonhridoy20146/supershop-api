import { sql } from "drizzle-orm";
import { db, type Tx } from "../../db/client";

/** The NOLOGIN role of migration 0050 whose RLS policies show one supplier's rows. */
export const SUPPLIER_PORTAL_ROLE = "supershop_supplier_portal";

/**
 * SUP-05 (D-124): runs `work` in a read-only transaction as the supplier-portal role with
 * `app.supplier_id` set, so PostgreSQL row-level security returns only this supplier's rows,
 * whatever the query asks for. Both settings are `LOCAL`: they end with the transaction and
 * never leak to the next user of the pooled connection.
 */
export function asSupplier<T>(supplierId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql.raw(`set local role ${SUPPLIER_PORTAL_ROLE}`));
      await tx.execute(sql`select set_config('app.supplier_id', ${supplierId}, true)`);
      return work(tx);
    },
    { accessMode: "read only" },
  );
}
