-- Hand-authored foundation SQL (docs/03-database.md §1, §2a, §5): extensions, the sync_version
-- change feed, append-only ledgers, the no-hard-delete rule for posted documents (VAT-08), and
-- monthly partitioning. Custom SQLSTATEs: SS001 = append-only violation, SS002 = posted delete.

CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- sync_version: one global sequence; every insert/update of a pulled table takes the next value
-- (docs/08-offline-sync.md §4).

CREATE SEQUENCE IF NOT EXISTS sync_version_seq AS bigint START WITH 1;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION set_sync_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.sync_version := nextval('sync_version_seq');
  RETURN NEW;
END;
$$;
--> statement-breakpoint

-- Join tables have no version of their own: a change bumps the parent row, and the change feed
-- sends the parent with its current memberships. Usage: touch_parent_sync_version('users', 'user_id').
-- Setting sync_version = 0 is a placeholder; the parent's set_sync_version trigger assigns it.
CREATE OR REPLACE FUNCTION touch_parent_sync_version() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  parent_table text := TG_ARGV[0];
  fk_column text := TG_ARGV[1];
  new_parent uuid;
  old_parent uuid;
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    new_parent := (to_jsonb(NEW) ->> fk_column)::uuid;
    EXECUTE format('UPDATE %I SET sync_version = 0 WHERE id = $1', parent_table) USING new_parent;
  END IF;
  IF TG_OP IN ('DELETE', 'UPDATE') THEN
    old_parent := (to_jsonb(OLD) ->> fk_column)::uuid;
    IF old_parent IS DISTINCT FROM new_parent THEN
      EXECUTE format('UPDATE %I SET sync_version = 0 WHERE id = $1', parent_table) USING old_parent;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER business_sync_version BEFORE INSERT OR UPDATE ON business
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER branches_sync_version BEFORE INSERT OR UPDATE ON branches
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER terminals_sync_version BEFORE INSERT OR UPDATE ON terminals
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER settings_sync_version BEFORE INSERT OR UPDATE ON settings
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER users_sync_version BEFORE INSERT OR UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER roles_sync_version BEFORE INSERT OR UPDATE ON roles
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER units_sync_version BEFORE INSERT OR UPDATE ON units
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER user_roles_touch_user AFTER INSERT OR UPDATE OR DELETE ON user_roles
  FOR EACH ROW EXECUTE FUNCTION touch_parent_sync_version('users', 'user_id');
--> statement-breakpoint
CREATE TRIGGER user_branches_touch_user AFTER INSERT OR UPDATE OR DELETE ON user_branches
  FOR EACH ROW EXECUTE FUNCTION touch_parent_sync_version('users', 'user_id');
--> statement-breakpoint
CREATE TRIGGER role_permissions_touch_role AFTER INSERT OR UPDATE OR DELETE ON role_permissions
  FOR EACH ROW EXECUTE FUNCTION touch_parent_sync_version('roles', 'role_id');
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Append-only ledgers: UPDATE and DELETE are rejected; corrections are new reversing rows.
-- (TRUNCATE is withheld from the application role by privileges, docs/06-security.md §12.)

CREATE OR REPLACE FUNCTION reject_ledger_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: the table is append-only; write a reversing row instead',
    TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'SS001';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- VAT-08: posted documents are never hard-deleted. Attach to every document table:
--   BEFORE DELETE ... EXECUTE FUNCTION reject_posted_delete('status', 'draft')  -- drafts deletable
--   BEFORE DELETE ... EXECUTE FUNCTION reject_posted_delete()                   -- never deletable

CREATE OR REPLACE FUNCTION reject_posted_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  current_status text;
BEGIN
  IF TG_NARGS > 1 THEN
    current_status := to_jsonb(OLD) ->> TG_ARGV[0];
    FOR i IN 1 .. TG_NARGS - 1 LOOP
      IF current_status = TG_ARGV[i] THEN
        RETURN OLD;
      END IF;
    END LOOP;
  END IF;
  RAISE EXCEPTION 'cannot delete % %: posted documents are kept (VAT-08); reverse them with a new document',
    TG_TABLE_NAME, to_jsonb(OLD) ->> 'id'
    USING ERRCODE = 'SS002';
END;
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Monthly range partitions (docs/03-database.md §2a). Creates the partitions from
-- `months_back` months before the current Asia/Dhaka month to `months_ahead` months after it,
-- named <table>_pYYYYMM. Idempotent; returns how many were created. Run by the migration and by
-- the partition-maintenance job (src/jobs/partitions.ts).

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
    created := created + 1;
  END LOOP;

  RETURN created;
END;
$$;
--> statement-breakpoint
SELECT ensure_monthly_partitions('audit_log', 1, 3);
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- The audit hash chain starts from a genesis hash of 64 zeros.

INSERT INTO audit_chain_head (id, last_seq, last_hash) VALUES (1, 0, repeat('0', 64));
