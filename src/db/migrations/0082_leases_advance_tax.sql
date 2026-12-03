CREATE TYPE "public"."advance_tax_kind" AS ENUM('collected', 'adjusted');--> statement-breakpoint
CREATE TYPE "public"."lease_status" AS ENUM('active', 'ended');--> statement-breakpoint
ALTER TYPE "public"."supplier_ledger_type" ADD VALUE 'rent';--> statement-breakpoint
ALTER TYPE "public"."supplier_ledger_type" ADD VALUE 'advance_tax';--> statement-breakpoint
CREATE TABLE "advance_tax_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" "advance_tax_kind" NOT NULL,
	"business_date" date NOT NULL,
	"supplier_id" uuid,
	"branch_id" uuid,
	"goods_receipt_id" uuid,
	"amount_paisa" bigint NOT NULL,
	"reference" text NOT NULL,
	"note" text,
	"journal_entry_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "advance_tax_entries_amount_ck" CHECK ("advance_tax_entries"."amount_paisa" > 0),
	CONSTRAINT "advance_tax_entries_kind_ck" CHECK (("advance_tax_entries"."kind" = 'collected') = ("advance_tax_entries"."supplier_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "lease_months" (
	"id" uuid PRIMARY KEY NOT NULL,
	"lease_id" uuid NOT NULL,
	"month_no" integer NOT NULL,
	"month" text NOT NULL,
	"opening_paisa" bigint NOT NULL,
	"interest_paisa" bigint NOT NULL,
	"rent_paisa" bigint NOT NULL,
	"principal_paisa" bigint NOT NULL,
	"closing_paisa" bigint NOT NULL,
	"depreciation_paisa" bigint NOT NULL,
	"booked_at" timestamp with time zone,
	"journal_entry_id" uuid,
	CONSTRAINT "lease_months_uq" UNIQUE("lease_id","month_no"),
	CONSTRAINT "lease_months_month_uq" UNIQUE("lease_id","month")
);
--> statement-breakpoint
CREATE TABLE "leases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"description" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"landlord_id" uuid NOT NULL,
	"start_on" date NOT NULL,
	"term_months" integer NOT NULL,
	"monthly_rent_paisa" bigint NOT NULL,
	"discount_rate_bp" integer NOT NULL,
	"present_value_paisa" bigint NOT NULL,
	"status" "lease_status" DEFAULT 'active' NOT NULL,
	"note" text,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "leases_code_uq" UNIQUE("code"),
	CONSTRAINT "leases_term_ck" CHECK ("leases"."term_months" between 2 and 360),
	CONSTRAINT "leases_rent_ck" CHECK ("leases"."monthly_rent_paisa" > 0 and "leases"."present_value_paisa" > 0),
	CONSTRAINT "leases_rate_ck" CHECK ("leases"."discount_rate_bp" between 0 and 5000)
);
--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "psr_valid_until" date;--> statement-breakpoint
ALTER TABLE "advance_tax_entries" ADD CONSTRAINT "advance_tax_entries_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "advance_tax_entries" ADD CONSTRAINT "advance_tax_entries_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "advance_tax_entries" ADD CONSTRAINT "advance_tax_entries_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "advance_tax_entries" ADD CONSTRAINT "advance_tax_entries_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "lease_months" ADD CONSTRAINT "lease_months_lease_id_leases_id_fk" FOREIGN KEY ("lease_id") REFERENCES "public"."leases"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "lease_months" ADD CONSTRAINT "lease_months_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "leases" ADD CONSTRAINT "leases_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "leases" ADD CONSTRAINT "leases_landlord_id_suppliers_id_fk" FOREIGN KEY ("landlord_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "leases" ADD CONSTRAINT "leases_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "leases" ADD CONSTRAINT "leases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "advance_tax_entries_kind_date_idx" ON "advance_tax_entries" USING btree ("kind","business_date");--> statement-breakpoint
CREATE INDEX "advance_tax_entries_supplier_id_idx" ON "advance_tax_entries" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "advance_tax_entries_branch_id_idx" ON "advance_tax_entries" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "advance_tax_entries_journal_entry_id_idx" ON "advance_tax_entries" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "advance_tax_entries_created_by_idx" ON "advance_tax_entries" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "lease_months_journal_entry_id_idx" ON "lease_months" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "leases_branch_id_idx" ON "leases" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "leases_landlord_id_idx" ON "leases" USING btree ("landlord_id");--> statement-breakpoint
CREATE INDEX "leases_journal_entry_id_idx" ON "leases" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "leases_created_by_idx" ON "leases" USING btree ("created_by");