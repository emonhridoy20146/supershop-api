-- Append-only ledgers also refuse TRUNCATE (docs/03-database.md §1). The row triggers do not
-- fire on TRUNCATE, and statement triggers are not inherited by partitions, so each partition
-- gets its own. (Detaching a partition or disabling a trigger needs table ownership, which the
-- runtime role loses in task 8.6.)

CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER stock_movements_no_truncate BEFORE TRUNCATE ON stock_movements
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER supplier_ledger_no_truncate BEFORE TRUNCATE ON supplier_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint

-- Gives one partition the truncate guard of its parent, when the parent has one.
CREATE OR REPLACE FUNCTION guard_partition_truncate(parent regclass, child regclass) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  parent_name text := (SELECT relname FROM pg_class WHERE oid = parent);
  child_name text := (SELECT relname FROM pg_class WHERE oid = child);
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = parent AND tgname = parent_name || '_no_truncate')
     AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = child AND tgname = child_name || '_no_truncate') THEN
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation()',
      child_name || '_no_truncate', child);
  END IF;
END;
$$;
--> statement-breakpoint
SELECT guard_partition_truncate(i.inhparent::regclass, i.inhrelid::regclass)
FROM pg_inherits i
WHERE i.inhparent IN ('audit_log'::regclass, 'stock_movements'::regclass);
--> statement-breakpoint

-- Same as in 0001, plus the truncate guard on every partition it creates.
CREATE OR REPLACE FUNCTION ensure_monthly_partitions(parent regclass, months_back integer, months_ahead integer)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  parent_schema text;
  parent_name text;
  key_type regtype;
  first_month date;
  month_start date;
  next_month date;
  lower_bound text;
  upper_bound text;
  partition_name text;
  created integer := 0;
BEGIN
  IF months_back < 0 OR months_ahead < 0 THEN
    RAISE EXCEPTION 'months_back and months_ahead must not be negative';
  END IF;

  SELECT n.nspname, c.relname INTO parent_schema, parent_name
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.oid = parent;

  SELECT a.atttypid::regtype INTO key_type
  FROM pg_partitioned_table p
  JOIN pg_attribute a ON a.attrelid = p.partrelid AND a.attnum = p.partattrs[0]
  WHERE p.partrelid = parent AND p.partstrat = 'r' AND p.partnatts = 1;

  IF key_type IS NULL THEN
    RAISE EXCEPTION '% is not range-partitioned on a single column', parent;
  END IF;
  IF key_type NOT IN ('date'::regtype, 'timestamp with time zone'::regtype) THEN
    RAISE EXCEPTION 'the partition key of % must be date or timestamptz, not %', parent, key_type;
  END IF;

  -- Several API instances, the migration and the job may call this at the same time.
  PERFORM pg_advisory_xact_lock(hashtext('ensure_monthly_partitions:' || parent::text));

  first_month := (date_trunc('month', now() AT TIME ZONE 'Asia/Dhaka')
    - make_interval(months => months_back))::date;

  FOR i IN 0 .. months_back + months_ahead LOOP
    month_start := (first_month + make_interval(months => i))::date;
    next_month := (month_start + interval '1 month')::date;
    partition_name := format('%s_p%s', parent_name, to_char(month_start, 'YYYYMM'));
    CONTINUE WHEN to_regclass(format('%I.%I', parent_schema, partition_name)) IS NOT NULL;

    IF key_type = 'date'::regtype THEN
      lower_bound := quote_literal(month_start::text);
      upper_bound := quote_literal(next_month::text);
    ELSE
      -- timestamptz keys use Asia/Dhaka month boundaries, like business dates.
      lower_bound := quote_literal((month_start::timestamp AT TIME ZONE 'Asia/Dhaka')::text);
      upper_bound := quote_literal((next_month::timestamp AT TIME ZONE 'Asia/Dhaka')::text);
    END IF;

    EXECUTE format('CREATE TABLE %I.%I PARTITION OF %I.%I FOR VALUES FROM (%s) TO (%s)',
      parent_schema, partition_name, parent_schema, parent_name, lower_bound, upper_bound);
    PERFORM guard_partition_truncate(parent, format('%I.%I', parent_schema, partition_name)::regclass);
    created := created + 1;
  END LOOP;

  RETURN created;
END;
$$;
--> statement-breakpoint

-- The head of the audit chain is updated by every audit insert but never removed.
CREATE TRIGGER audit_chain_head_no_delete BEFORE DELETE ON audit_chain_head
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER audit_chain_head_no_truncate BEFORE TRUNCATE ON audit_chain_head
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
