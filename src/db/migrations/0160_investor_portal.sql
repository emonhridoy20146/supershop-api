ALTER TYPE "public"."otp_purpose" ADD VALUE 'investor_login';--> statement-breakpoint
ALTER TYPE "public"."user_type" ADD VALUE 'investor';--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "investor_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_investor_id_investors_id_fk" FOREIGN KEY ("investor_id") REFERENCES "public"."investors"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "users_investor_id_idx" ON "users" USING btree ("investor_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_investor_ck" CHECK (("users"."investor_id" is not null) = ("users"."type"::text = 'investor'));--> statement-breakpoint
-- FRN-05 (D-222): row-level security as the second layer of investor isolation, as for suppliers
-- (0050). Investor-portal requests run in a read-only transaction that switches to the NOLOGIN
-- role `supershop_investor_portal` and sets `app.investor_id`; the policies below then return
-- only that investor's rows. Staff requests run as the table owner and bypass RLS (enabled, not
-- forced). The role reads only the tables and columns the portal needs.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supershop_investor_portal') THEN
    CREATE ROLE supershop_investor_portal NOLOGIN NOSUPERUSER NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;--> statement-breakpoint
GRANT supershop_investor_portal TO CURRENT_USER;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO supershop_investor_portal;--> statement-breakpoint
CREATE OR REPLACE FUNCTION portal_investor_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.investor_id', true), '')::uuid $$;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION portal_investor_id() TO supershop_investor_portal;--> statement-breakpoint
-- Names the statements print; no other column of these tables.
GRANT SELECT (id, code, name) ON branches TO supershop_investor_portal;--> statement-breakpoint
GRANT SELECT (id, name) ON users TO supershop_investor_portal;--> statement-breakpoint
GRANT SELECT (id, name) ON cash_accounts TO supershop_investor_portal;--> statement-breakpoint
GRANT SELECT (id, system_key) ON accounts TO supershop_investor_portal;--> statement-breakpoint
GRANT SELECT (account_id, branch_id, business_date, debit_paisa, credit_paisa) ON journal_lines
  TO supershop_investor_portal;--> statement-breakpoint
GRANT SELECT ON investors, investor_stores, investor_charges, investor_ledger, investor_settlements
  TO supershop_investor_portal;--> statement-breakpoint
ALTER TABLE investors ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY investors_portal ON investors FOR SELECT TO supershop_investor_portal
  USING (id = portal_investor_id());--> statement-breakpoint
ALTER TABLE investor_stores ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY investor_stores_portal ON investor_stores FOR SELECT TO supershop_investor_portal
  USING (investor_id = portal_investor_id());--> statement-breakpoint
ALTER TABLE investor_charges ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY investor_charges_portal ON investor_charges FOR SELECT TO supershop_investor_portal
  USING (investor_id = portal_investor_id());--> statement-breakpoint
ALTER TABLE investor_ledger ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY investor_ledger_portal ON investor_ledger FOR SELECT TO supershop_investor_portal
  USING (investor_id = portal_investor_id());--> statement-breakpoint
-- Drafts and cancelled settlements are the business's working papers.
ALTER TABLE investor_settlements ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY investor_settlements_portal ON investor_settlements FOR SELECT TO supershop_investor_portal
  USING (investor_id = portal_investor_id() AND status IN ('approved', 'paid'));--> statement-breakpoint
-- Only the gross-margin lines of the investor's own stores, inside each agreement's dates.
ALTER TABLE journal_lines ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY journal_lines_investor_portal ON journal_lines FOR SELECT TO supershop_investor_portal
  USING (
    EXISTS (
      SELECT 1 FROM investor_stores s
      WHERE s.branch_id = journal_lines.branch_id
        AND journal_lines.business_date >= s.starts_on
        AND (s.ends_on IS NULL OR journal_lines.business_date <= s.ends_on)
    )
    AND EXISTS (
      SELECT 1 FROM accounts a
      WHERE a.id = journal_lines.account_id
        AND a.system_key IN ('sales', 'sales_returns', 'cogs', 'purchase_rebates')
    )
  );
