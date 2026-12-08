CREATE TYPE "public"."funder_claim_line_source" AS ENUM('sale_promotion', 'return_promotion', 'bank_points', 'bank_points_refund');--> statement-breakpoint
CREATE TYPE "public"."funder_claim_status" AS ENUM('open', 'settled', 'closed');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'funder_claim' BEFORE 'debit_note';--> statement-breakpoint
ALTER TYPE "public"."supplier_claim_type" ADD VALUE 'promotion_funding';--> statement-breakpoint
CREATE TABLE "funder_claim_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"claim_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"source" "funder_claim_line_source" NOT NULL,
	"source_id" uuid NOT NULL,
	"source_key" text NOT NULL,
	"promotion_id" uuid,
	"business_date" date NOT NULL,
	"document_number" text NOT NULL,
	"card_bin" text,
	"amount_paisa" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "funder_claim_lines_source_uq" UNIQUE("source","source_id","source_key"),
	CONSTRAINT "funder_claim_lines_line_uq" UNIQUE("claim_id","line_no"),
	CONSTRAINT "funder_claim_lines_amount_ck" CHECK ("funder_claim_lines"."amount_paisa" <> 0)
);
--> statement-breakpoint
CREATE TABLE "funder_claim_receipts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"claim_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"received_on" date NOT NULL,
	"reference" text,
	"journal_entry_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "funder_claim_receipts_amount_ck" CHECK ("funder_claim_receipts"."amount_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "funder_claims" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"source" "promotion_funding_source" NOT NULL,
	"funder_id" uuid NOT NULL,
	"supplier_id" uuid,
	"supplier_claim_id" uuid,
	"period_from" date NOT NULL,
	"period_to" date NOT NULL,
	"claimed_paisa" bigint NOT NULL,
	"received_paisa" bigint DEFAULT 0 NOT NULL,
	"written_off_paisa" bigint DEFAULT 0 NOT NULL,
	"status" "funder_claim_status" DEFAULT 'open' NOT NULL,
	"note" text,
	"close_reason" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"closed_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "funder_claims_number_uq" UNIQUE("number"),
	CONSTRAINT "funder_claims_source_ck" CHECK ("funder_claims"."source" <> 'shop'),
	CONSTRAINT "funder_claims_period_ck" CHECK ("funder_claims"."period_from" <= "funder_claims"."period_to"),
	CONSTRAINT "funder_claims_amounts_ck" CHECK ("funder_claims"."claimed_paisa" > 0 and "funder_claims"."received_paisa" >= 0 and "funder_claims"."written_off_paisa" >= 0 and "funder_claims"."received_paisa" + "funder_claims"."written_off_paisa" <= "funder_claims"."claimed_paisa"),
	CONSTRAINT "funder_claims_supplier_ck" CHECK (("funder_claims"."source" in ('supplier', 'brand')) = ("funder_claims"."supplier_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "sale_return_promotions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sale_return_id" uuid NOT NULL,
	"promotion_id" uuid NOT NULL,
	"funded_paisa" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sale_return_promotions_uq" UNIQUE("sale_return_id","promotion_id"),
	CONSTRAINT "sale_return_promotions_funded_ck" CHECK ("sale_return_promotions"."funded_paisa" > 0)
);
--> statement-breakpoint
ALTER TABLE "funder_claim_lines" ADD CONSTRAINT "funder_claim_lines_claim_id_funder_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."funder_claims"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "funder_claim_lines" ADD CONSTRAINT "funder_claim_lines_promotion_id_promotions_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."promotions"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "funder_claim_receipts" ADD CONSTRAINT "funder_claim_receipts_claim_id_funder_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."funder_claims"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "funder_claim_receipts" ADD CONSTRAINT "funder_claim_receipts_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "funder_claim_receipts" ADD CONSTRAINT "funder_claim_receipts_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "funder_claim_receipts" ADD CONSTRAINT "funder_claim_receipts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "funder_claims" ADD CONSTRAINT "funder_claims_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "funder_claims" ADD CONSTRAINT "funder_claims_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "funder_claims" ADD CONSTRAINT "funder_claims_supplier_claim_id_supplier_claims_id_fk" FOREIGN KEY ("supplier_claim_id") REFERENCES "public"."supplier_claims"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "funder_claims" ADD CONSTRAINT "funder_claims_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "funder_claims" ADD CONSTRAINT "funder_claims_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sale_return_promotions" ADD CONSTRAINT "sale_return_promotions_sale_return_id_sale_returns_id_fk" FOREIGN KEY ("sale_return_id") REFERENCES "public"."sale_returns"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sale_return_promotions" ADD CONSTRAINT "sale_return_promotions_promotion_id_promotions_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."promotions"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "funder_claim_lines_promotion_id_idx" ON "funder_claim_lines" USING btree ("promotion_id");--> statement-breakpoint
CREATE INDEX "funder_claim_receipts_claim_idx" ON "funder_claim_receipts" USING btree ("claim_id");--> statement-breakpoint
CREATE INDEX "funder_claim_receipts_cash_account_id_idx" ON "funder_claim_receipts" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "funder_claim_receipts_journal_entry_id_idx" ON "funder_claim_receipts" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "funder_claim_receipts_created_by_idx" ON "funder_claim_receipts" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "funder_claims_branch_idx" ON "funder_claims" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "funder_claims_funder_idx" ON "funder_claims" USING btree ("source","funder_id","status");--> statement-breakpoint
CREATE INDEX "funder_claims_supplier_id_idx" ON "funder_claims" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "funder_claims_supplier_claim_id_idx" ON "funder_claims" USING btree ("supplier_claim_id");--> statement-breakpoint
CREATE INDEX "funder_claims_created_by_idx" ON "funder_claims" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "funder_claims_closed_by_idx" ON "funder_claims" USING btree ("closed_by");--> statement-breakpoint
CREATE INDEX "sale_return_promotions_promotion_id_idx" ON "sale_return_promotions" USING btree ("promotion_id");--> statement-breakpoint
CREATE TRIGGER "funder_claim_lines_append_only" BEFORE UPDATE OR DELETE ON "funder_claim_lines" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER "funder_claim_receipts_append_only" BEFORE UPDATE OR DELETE ON "funder_claim_receipts" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER "sale_return_promotions_append_only" BEFORE UPDATE OR DELETE ON "sale_return_promotions" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
