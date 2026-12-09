-- D-245: in production the API connects as a role that owns nothing (src/db/grants.ts). The two
-- maintenance jobs that need table ownership run through these functions, which run as the
-- migration owner. Any later CREATE OR REPLACE of them must keep SECURITY DEFINER and the
-- search_path (src/db/grants.test.ts checks).

ALTER FUNCTION ensure_monthly_partitions(regclass, integer, integer)
  SECURITY DEFINER SET search_path = public, pg_temp;
--> statement-breakpoint
REVOKE ALL ON FUNCTION ensure_monthly_partitions(regclass, integer, integer) FROM PUBLIC;
--> statement-breakpoint

-- OPS-06 (D-235): moves one monthly partition and its indexes to the archive tablespace. Only a
-- partition of a partitioned table, only to an existing tablespace. The caller sets lock_timeout.
CREATE OR REPLACE FUNCTION archive_partition(part regclass, target name) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  index_name regclass;
  moved integer := 0;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_inherits i
    JOIN pg_partitioned_table p ON p.partrelid = i.inhparent
    WHERE i.inhrelid = part
  ) THEN
    RAISE EXCEPTION '% is not a partition of a partitioned table', part;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tablespace WHERE spcname = target) THEN
    RAISE EXCEPTION 'tablespace % does not exist', target;
  END IF;
  EXECUTE format('ALTER TABLE %s SET TABLESPACE %I', part, target);
  FOR index_name IN SELECT indexrelid::regclass FROM pg_index WHERE indrelid = part LOOP
    EXECUTE format('ALTER INDEX %s SET TABLESPACE %I', index_name, target);
    moved := moved + 1;
  END LOOP;
  RETURN moved;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION archive_partition(regclass, name) FROM PUBLIC;
