CREATE TYPE "public"."store_credit_entry_type" AS ENUM('refund', 'spend', 'restore', 'adjust');--> statement-breakpoint
CREATE TYPE "public"."refund_channel" AS ENUM('cash', 'store_credit');--> statement-breakpoint
CREATE TABLE "customer_store_credit" (
	"customer_id" uuid PRIMARY KEY NOT NULL,
	"balance_paisa" bigint DEFAULT 0 NOT NULL,
	"sync_version" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_store_credit_balance_ck" CHECK ("customer_store_credit"."balance_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "store_credit_ledger" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"branch_id" uuid,
	"type" "store_credit_entry_type" NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"balance_after_paisa" bigint NOT NULL,
	"business_date" date NOT NULL,
	"ref_type" text,
	"ref_id" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "store_credit_ledger_amounts_ck" CHECK ("store_credit_ledger"."amount_paisa" <> 0 and "store_credit_ledger"."balance_after_paisa" >= 0)
);
--> statement-breakpoint
ALTER TABLE "sale_return_refunds" DROP CONSTRAINT "sale_return_refunds_method_uq";--> statement-breakpoint
ALTER TABLE "sale_return_refunds" ADD COLUMN "refund_to" "refund_channel" NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_store_credit" ADD CONSTRAINT "customer_store_credit_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "store_credit_ledger" ADD CONSTRAINT "store_credit_ledger_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "store_credit_ledger" ADD CONSTRAINT "store_credit_ledger_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "store_credit_ledger" ADD CONSTRAINT "store_credit_ledger_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "store_credit_ledger_customer_idx" ON "store_credit_ledger" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "store_credit_ledger_ref_idx" ON "store_credit_ledger" USING btree ("ref_type","ref_id");--> statement-breakpoint
CREATE INDEX "store_credit_ledger_branch_id_idx" ON "store_credit_ledger" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "store_credit_ledger_created_by_idx" ON "store_credit_ledger" USING btree ("created_by");--> statement-breakpoint
ALTER TABLE "sale_return_refunds" ADD CONSTRAINT "sale_return_refunds_method_uq" UNIQUE("sale_return_id","method","refund_to");--> statement-breakpoint
-- Hand-authored: append-only ledger, change feed and no deletes (docs/03-database.md §1).
CREATE TRIGGER store_credit_ledger_append_only BEFORE UPDATE OR DELETE ON store_credit_ledger
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER store_credit_ledger_no_truncate BEFORE TRUNCATE ON store_credit_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER customer_store_credit_sync_version BEFORE INSERT OR UPDATE ON customer_store_credit
  FOR EACH ROW EXECUTE FUNCTION set_sync_version();
--> statement-breakpoint
CREATE TRIGGER customer_store_credit_no_delete BEFORE DELETE ON customer_store_credit
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
