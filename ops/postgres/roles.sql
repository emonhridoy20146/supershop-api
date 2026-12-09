-- D-245: the database roles of a staging or production server. Run once, as a superuser, on
-- the database server after creating the cluster (docs/10-deployment.md §3):
--
--   sudo -u postgres psql -v ON_ERROR_STOP=1 \
--     -v owner_password="$OWNER_PASSWORD" -v app_password="$APP_PASSWORD" -f roles.sql
--
-- Passwords come from the secret store, never from this file. Re-running is safe.
--
-- supershop_owner  owns every table; runs migrations only (the deploy's migrate step).
-- supershop_app    what the API and worker connect as: data rights only, given after every
--                  migration by src/db/grants.ts (DATABASE_APP_ROLE=supershop_app). BYPASSRLS
--                  because staff requests read across suppliers; the portal requests switch to
--                  the row-level-security roles, which do not bypass it.

SELECT format('CREATE ROLE supershop_owner LOGIN NOSUPERUSER NOBYPASSRLS CREATEROLE PASSWORD %L', :'owner_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supershop_owner') \gexec
SELECT format('CREATE ROLE supershop_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD %L', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supershop_app') \gexec

-- Every new login role is limited; the API's pool size stays below this.
ALTER ROLE supershop_app CONNECTION LIMIT 120;
ALTER ROLE supershop_app SET statement_timeout = '60s';
ALTER ROLE supershop_app SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE supershop_owner SET lock_timeout = '10s';

SELECT 'CREATE DATABASE supershop OWNER supershop_owner'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'supershop') \gexec

\connect supershop
-- Nobody but the owner creates objects; the app role connects and changes data only.
REVOKE ALL ON DATABASE supershop FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE supershop TO supershop_app;
GRANT CONNECT, CREATE ON DATABASE supershop TO supershop_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO supershop_owner;
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
-- A named point to recover to just before each deploy's migration (deploy.sh).
GRANT EXECUTE ON FUNCTION pg_create_restore_point(text) TO supershop_owner;
-- The health page reads replication and statement statistics.
GRANT pg_monitor TO supershop_app;

-- OPS-06 (D-235): the archive tablespace on cheaper storage, if the server has one. Create it
-- as postgres, then let the owner move partitions there (archive_partition()):
--   CREATE TABLESPACE archive LOCATION '/srv/pg-archive';
--   GRANT CREATE ON TABLESPACE archive TO supershop_owner;
