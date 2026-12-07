/**
 * Tables range-partitioned by month (docs/03-database.md §2a). Every table listed here gets its
 * partitions from `ensure_monthly_partitions()`; add each new partitioned table in the task that
 * creates it.
 */
export const PARTITIONED_TABLES = [
  "audit_log",
  "stock_movements",
  "sales",
  "sale_items",
  "sale_payments",
  "cash_movements",
  "journal_lines",
  "channel_messages",
] as const;

/** Partitions kept ready before and after the current month. */
export const PARTITION_MONTHS_BACK = 1;
export const PARTITION_MONTHS_AHEAD = 3;
