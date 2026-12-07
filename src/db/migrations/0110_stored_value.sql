CREATE TYPE "public"."gift_card_movement_kind" AS ENUM('sale', 'redeem', 'refund', 'adjust', 'expire', 'reversal');--> statement-breakpoint
CREATE TYPE "public"."gift_card_source" AS ENUM('sold', 'complimentary');--> statement-breakpoint
CREATE TYPE "public"."gift_card_status" AS ENUM('inactive', 'active', 'blocked', 'expired');--> statement-breakpoint
CREATE TYPE "public"."stored_value_kind" AS ENUM('gift_card_sale', 'gift_card_issue', 'wallet_topup', 'wallet_withdraw');--> statement-breakpoint
CREATE TYPE "public"."stored_value_method" AS ENUM('cash', 'bkash', 'nagad', 'rocket', 'card', 'bank', 'bangla_qr');--> statement-breakpoint
ALTER TYPE "public"."store_credit_entry_type" ADD VALUE 'topup';--> statement-breakpoint
ALTER TYPE "public"."store_credit_entry_type" ADD VALUE 'withdraw';--> statement-breakpoint
ALTER TYPE "public"."store_credit_entry_type" ADD VALUE 'cashback';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'stored_value';--> statement-breakpoint
ALTER TYPE "public"."refund_channel" ADD VALUE 'gift_card';--> statement-breakpoint
ALTER TYPE "public"."cash_movement_type" ADD VALUE 'gift_card';--> statement-breakpoint
ALTER TYPE "public"."cash_movement_type" ADD VALUE 'wallet_topup';--> statement-breakpoint
ALTER TYPE "public"."cash_movement_type" ADD VALUE 'wallet_withdraw';--> statement-breakpoint
CREATE TABLE "gift_card_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"count" integer NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "gift_card_batches_count_ck" CHECK ("gift_card_batches"."count" between 1 and 1000)
);
--> statement-breakpoint
CREATE TABLE "gift_card_ledger" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gift_card_id" uuid NOT NULL,
	"kind" "gift_card_movement_kind" NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"balance_after_paisa" bigint NOT NULL,
	"branch_id" uuid,
	"business_date" date NOT NULL,
	"ref_type" text,
	"ref_id" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "gift_card_ledger_amounts_ck" CHECK ("gift_card_ledger"."amount_paisa" <> 0 and "gift_card_ledger"."balance_after_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "gift_cards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"last4" text NOT NULL,
	"batch_id" uuid,
	"status" "gift_card_status" DEFAULT 'inactive' NOT NULL,
	"source" "gift_card_source",
	"initial_paisa" bigint DEFAULT 0 NOT NULL,
	"balance_paisa" bigint DEFAULT 0 NOT NULL,
	"expires_on" date,
	"customer_id" uuid,
	"sold_at" timestamp with time zone,
	"sold_branch_id" uuid,
	"blocked_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gift_cards_code_hash_uq" UNIQUE("code_hash"),
	CONSTRAINT "gift_cards_values_ck" CHECK ("gift_cards"."balance_paisa" >= 0 and "gift_cards"."initial_paisa" >= 0 and "gift_cards"."last4" ~ '^[0-9]{4}$' and ("gift_cards"."status" = 'inactive') = ("gift_cards"."source" is null))
);
--> statement-breakpoint
CREATE TABLE "stored_value_transactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"kind" "stored_value_kind" NOT NULL,
	"branch_id" uuid NOT NULL,
	"terminal_id" uuid,
	"shift_id" uuid,
	"business_date" date NOT NULL,
	"customer_id" uuid,
	"method" "stored_value_method",
	"amount_paisa" bigint NOT NULL,
	"reference" text,
	"note" text,
	"verified_at" timestamp with time zone,
	"verified_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "stored_value_transactions_number_uq" UNIQUE("number"),
	CONSTRAINT "stored_value_transactions_values_ck" CHECK ("stored_value_transactions"."amount_paisa" > 0 and (("stored_value_transactions"."kind" = 'gift_card_issue') = ("stored_value_transactions"."method" is null)) and ("stored_value_transactions"."kind" not in ('wallet_topup', 'wallet_withdraw') or "stored_value_transactions"."customer_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "gift_card_batches" ADD CONSTRAINT "gift_card_batches_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "gift_card_ledger" ADD CONSTRAINT "gift_card_ledger_gift_card_id_gift_cards_id_fk" FOREIGN KEY ("gift_card_id") REFERENCES "public"."gift_cards"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "gift_card_ledger" ADD CONSTRAINT "gift_card_ledger_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "gift_card_ledger" ADD CONSTRAINT "gift_card_ledger_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "gift_cards" ADD CONSTRAINT "gift_cards_batch_id_gift_card_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."gift_card_batches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "gift_cards" ADD CONSTRAINT "gift_cards_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "gift_cards" ADD CONSTRAINT "gift_cards_sold_branch_id_branches_id_fk" FOREIGN KEY ("sold_branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "stored_value_transactions" ADD CONSTRAINT "stored_value_transactions_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "stored_value_transactions" ADD CONSTRAINT "stored_value_transactions_terminal_id_terminals_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "stored_value_transactions" ADD CONSTRAINT "stored_value_transactions_shift_id_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."shifts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "stored_value_transactions" ADD CONSTRAINT "stored_value_transactions_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "stored_value_transactions" ADD CONSTRAINT "stored_value_transactions_verified_by_users_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "stored_value_transactions" ADD CONSTRAINT "stored_value_transactions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "gift_card_batches_created_by_idx" ON "gift_card_batches" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "gift_card_ledger_card_idx" ON "gift_card_ledger" USING btree ("gift_card_id","created_at");--> statement-breakpoint
CREATE INDEX "gift_card_ledger_ref_idx" ON "gift_card_ledger" USING btree ("ref_type","ref_id");--> statement-breakpoint
CREATE INDEX "gift_card_ledger_branch_idx" ON "gift_card_ledger" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "gift_card_ledger_created_by_idx" ON "gift_card_ledger" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "gift_cards_status_idx" ON "gift_cards" USING btree ("status","expires_on");--> statement-breakpoint
CREATE INDEX "gift_cards_last4_idx" ON "gift_cards" USING btree ("last4");--> statement-breakpoint
CREATE INDEX "gift_cards_batch_id_idx" ON "gift_cards" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "gift_cards_customer_id_idx" ON "gift_cards" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "gift_cards_sold_branch_id_idx" ON "gift_cards" USING btree ("sold_branch_id");--> statement-breakpoint
CREATE INDEX "stored_value_transactions_branch_idx" ON "stored_value_transactions" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "stored_value_transactions_customer_idx" ON "stored_value_transactions" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "stored_value_transactions_terminal_id_idx" ON "stored_value_transactions" USING btree ("terminal_id");--> statement-breakpoint
CREATE INDEX "stored_value_transactions_shift_id_idx" ON "stored_value_transactions" USING btree ("shift_id");--> statement-breakpoint
CREATE INDEX "stored_value_transactions_verified_by_idx" ON "stored_value_transactions" USING btree ("verified_by");--> statement-breakpoint
CREATE INDEX "stored_value_transactions_created_by_idx" ON "stored_value_transactions" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "stored_value_transactions_unverified_idx" ON "stored_value_transactions" USING btree ("business_date") WHERE "stored_value_transactions"."verified_at" is null and "stored_value_transactions"."method" in ('bkash', 'nagad', 'rocket', 'bangla_qr');--> statement-breakpoint
CREATE TRIGGER gift_card_ledger_append_only BEFORE UPDATE OR DELETE ON gift_card_ledger FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
