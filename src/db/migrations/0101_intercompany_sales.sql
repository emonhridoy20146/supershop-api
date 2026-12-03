ALTER TYPE "public"."document_type" ADD VALUE 'intercompany_invoice';--> statement-breakpoint
CREATE TABLE "intercompany_settlements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"transfer_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"seller_branch_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"business_date" date NOT NULL,
	"from_cash_account_id" uuid NOT NULL,
	"to_cash_account_id" uuid NOT NULL,
	"reference" text,
	"journal_entry_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "intercompany_settlements_amount_ck" CHECK ("intercompany_settlements"."amount_paisa" > 0)
);
--> statement-breakpoint
ALTER TABLE "transfer_items" ADD COLUMN "unit_price_paisa" bigint;--> statement-breakpoint
ALTER TABLE "transfer_items" ADD COLUMN "vat_rate_bp" integer;--> statement-breakpoint
ALTER TABLE "transfer_items" ADD COLUMN "net_paisa" bigint;--> statement-breakpoint
ALTER TABLE "transfer_items" ADD COLUMN "vat_paisa" bigint;--> statement-breakpoint
ALTER TABLE "transfer_items" ADD COLUMN "buyer_value_paisa" bigint;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "seller_entity_id" uuid;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "buyer_entity_id" uuid;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "invoice_no" text;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "taxable_paisa" bigint;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "vat_paisa" bigint;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "total_paisa" bigint;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "vat_claimable" boolean;--> statement-breakpoint
ALTER TABLE "intercompany_settlements" ADD CONSTRAINT "intercompany_settlements_transfer_id_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transfers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "intercompany_settlements" ADD CONSTRAINT "intercompany_settlements_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "intercompany_settlements" ADD CONSTRAINT "intercompany_settlements_seller_branch_id_branches_id_fk" FOREIGN KEY ("seller_branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "intercompany_settlements" ADD CONSTRAINT "intercompany_settlements_from_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("from_cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "intercompany_settlements" ADD CONSTRAINT "intercompany_settlements_to_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("to_cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "intercompany_settlements" ADD CONSTRAINT "intercompany_settlements_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "intercompany_settlements" ADD CONSTRAINT "intercompany_settlements_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "intercompany_settlements_transfer_idx" ON "intercompany_settlements" USING btree ("transfer_id","created_at");--> statement-breakpoint
CREATE INDEX "intercompany_settlements_branch_id_idx" ON "intercompany_settlements" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "intercompany_settlements_seller_branch_id_idx" ON "intercompany_settlements" USING btree ("seller_branch_id");--> statement-breakpoint
CREATE INDEX "intercompany_settlements_from_cash_account_id_idx" ON "intercompany_settlements" USING btree ("from_cash_account_id");--> statement-breakpoint
CREATE INDEX "intercompany_settlements_to_cash_account_id_idx" ON "intercompany_settlements" USING btree ("to_cash_account_id");--> statement-breakpoint
CREATE INDEX "intercompany_settlements_journal_entry_id_idx" ON "intercompany_settlements" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "intercompany_settlements_created_by_idx" ON "intercompany_settlements" USING btree ("created_by");--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_seller_entity_id_legal_entities_id_fk" FOREIGN KEY ("seller_entity_id") REFERENCES "public"."legal_entities"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_buyer_entity_id_legal_entities_id_fk" FOREIGN KEY ("buyer_entity_id") REFERENCES "public"."legal_entities"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "transfers_seller_entity_id_idx" ON "transfers" USING btree ("seller_entity_id");--> statement-breakpoint
CREATE INDEX "transfers_buyer_entity_id_idx" ON "transfers" USING btree ("buyer_entity_id");--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_invoice_no_uq" UNIQUE("invoice_no");--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_intercompany_ck" CHECK (("transfers"."seller_entity_id" is null) = ("transfers"."buyer_entity_id" is null) and ("transfers"."seller_entity_id" is null or "transfers"."seller_entity_id" <> "transfers"."buyer_entity_id"));--> statement-breakpoint
-- D-159 (Q-ORG13): settlements are append-only, like the ledgers they post to.
CREATE TRIGGER intercompany_settlements_immutable BEFORE UPDATE OR DELETE ON intercompany_settlements
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
