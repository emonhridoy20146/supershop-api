import type { ErasureBlocker } from "@supershop/shared";
import { sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import type { PersonalDataField } from "./data-map";
import { seal } from "../../lib/secret-box";

const PLACEHOLDER = "Erased";

function replacement(field: PersonalDataField): SQL {
  const text = field.placeholder ?? PLACEHOLDER;
  // CUS-12 (D-244): a sealed column gets the placeholder sealed, so it still opens.
  if (field.sealedWith) return sql`${seal(field.sealedWith, text)}::text`;
  if (field.json) return sql`jsonb_build_object('line', ${text}::text)`;
  if (field.unique) return sql`${text}::text || ':' || id::text`;
  return sql`${text}::text`;
}

function valueOf(field: PersonalDataField): SQL {
  const byAction = {
    blank: sql`''`,
    null: sql`null`,
    keep: sql`${sql.identifier(field.column)}`,
    replace: replacement(field),
  };
  return byAction[field.onErase];
}

/** Writes the erased values into one table's rows of the customer; the count of rows touched. */
export async function eraseTable(
  database: DbOrTx,
  table: string,
  fields: readonly PersonalDataField[],
  customerId: string,
): Promise<number> {
  const [first] = fields;
  if (!first?.customerKey) return 0;
  const sets = sql.join(
    fields.map((field) => sql`${sql.identifier(field.column)} = ${valueOf(field)}`),
    sql`, `,
  );
  const result = await database.execute(
    sql`update ${sql.identifier(table)} set ${sets} where ${sql.identifier(first.customerKey)} = ${customerId}::uuid`,
  );
  return result.rowCount ?? 0;
}

export async function markErased(database: DbOrTx, customerId: string, at: Date): Promise<void> {
  await database.execute(sql`update customers
    set anonymised_at = ${at}, is_active = false, marketing_consent = false, updated_at = ${at}
    where id = ${customerId}::uuid`);
}

const BLOCKER_SQL: Readonly<Record<Exclude<ErasureBlocker, "legal_hold">, (id: string) => SQL>> = {
  already_erased: (id) =>
    sql`exists (select 1 from customers where id = ${id}::uuid and anonymised_at is not null)`,
  credit_balance: (id) => sql`coalesce((select balance_after_paisa from customer_ledger
    where customer_id = ${id}::uuid order by created_at desc, id desc limit 1), 0) <> 0`,
  store_credit: (id) => sql`exists (select 1 from customer_store_credit
    where customer_id = ${id}::uuid and balance_paisa <> 0)`,
  stored_value: (id) => sql`exists (select 1 from gift_cards
    where customer_id = ${id}::uuid and status = 'active' and balance_paisa > 0)`,
  open_orders: (id) => sql`exists (select 1 from orders where customer_id = ${id}::uuid
    and status in ('placed', 'confirmed', 'picking', 'packed', 'out_for_delivery'))`,
};

/** The money or work still open for a customer, which erasure would orphan. */
export async function openBlockers(
  database: DbOrTx,
  customerId: string,
): Promise<ErasureBlocker[]> {
  const keys = Object.keys(BLOCKER_SQL) as Exclude<ErasureBlocker, "legal_hold">[];
  const checks = keys.map(
    (key) => sql`select ${key}::text as key where ${BLOCKER_SQL[key](customerId)}`,
  );
  const result = await database.execute<{ key: ErasureBlocker }>(
    sql.join(checks, sql` union all `),
  );
  return result.rows.map((row) => row.key);
}
