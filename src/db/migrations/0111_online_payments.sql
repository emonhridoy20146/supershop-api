CREATE TYPE "public"."payment_confirmation" AS ENUM('callback', 'provider_query', 'manual');--> statement-breakpoint
CREATE TYPE "public"."payment_intent_provider" AS ENUM('bkash', 'nagad', 'sslcommerz', 'bangla_qr');--> statement-breakpoint
CREATE TYPE "public"."payment_intent_purpose" AS ENUM('pos_sale', 'online_order');--> statement-breakpoint
CREATE TYPE "public"."payment_intent_status" AS ENUM('created', 'pending', 'paid', 'failed', 'cancelled', 'expired', 'refunded', 'partially_refunded');--> statement-breakpoint
CREATE TYPE "public"."payment_refund_reason" AS ENUM('order_cancelled', 'order_adjusted', 'sale_return', 'duplicate', 'wrong_amount', 'manual');--> statement-breakpoint
CREATE TYPE "public"."payment_refund_status" AS ENUM('requested', 'processing', 'succeeded', 'failed');--> statement-breakpoint
CREATE TYPE "public"."payment_settlement_status" AS ENUM('draft', 'posted', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."settlement_line_match" AS ENUM('payment', 'refund', 'unmatched', 'amount_mismatch', 'duplicate');--> statement-breakpoint
ALTER TYPE "public"."payment_method" ADD VALUE 'online';--> statement-breakpoint
ALTER TYPE "public"."order_payment_method" ADD VALUE 'online';--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'order_payment_link';--> statement-breakpoint
CREATE TABLE "payment_intents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" "payment_intent_provider" NOT NULL,
	"purpose" "payment_intent_purpose" NOT NULL,
	"branch_id" uuid NOT NULL,
	"terminal_id" uuid,
	"order_id" uuid,
	"customer_id" uuid,
	"sale_id" uuid,
	"amount_paisa" bigint NOT NULL,
	"applied_paisa" bigint DEFAULT 0 NOT NULL,
	"refunded_paisa" bigint DEFAULT 0 NOT NULL,
	"status" "payment_intent_status" DEFAULT 'created' NOT NULL,
	"reference" text NOT NULL,
	"bill_ref" text,
	"qr_payload" text,
	"redirect_url" text,
	"provider_payment_id" text,
	"transaction_id" text,
	"confirmed_via" "payment_confirmation",
	"confirmed_by" uuid,
	"failure_reason" text,
	"raw" jsonb,
	"settlement_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_intents_reference_uq" UNIQUE("reference"),
	CONSTRAINT "payment_intents_amount_ck" CHECK ("payment_intents"."amount_paisa" > 0),
	CONSTRAINT "payment_intents_used_ck" CHECK ("payment_intents"."applied_paisa" >= 0 and "payment_intents"."refunded_paisa" >= 0 and "payment_intents"."applied_paisa" + "payment_intents"."refunded_paisa" <= "payment_intents"."amount_paisa"),
	CONSTRAINT "payment_intents_purpose_ck" CHECK (("payment_intents"."purpose" = 'pos_sale' and "payment_intents"."terminal_id" is not null) or ("payment_intents"."purpose" = 'online_order' and "payment_intents"."order_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "payment_refunds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"intent_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"reason" "payment_refund_reason" NOT NULL,
	"note" text,
	"status" "payment_refund_status" DEFAULT 'requested' NOT NULL,
	"provider_ref" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sale_return_id" uuid,
	"settlement_id" uuid,
	"requested_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_refunds_amount_ck" CHECK ("payment_refunds"."amount_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "payment_settlement_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"settlement_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"transaction_id" text NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"fee_paisa" bigint DEFAULT 0 NOT NULL,
	"match" "settlement_line_match" NOT NULL,
	"intent_id" uuid,
	"refund_id" uuid,
	"expected_paisa" bigint,
	"branch_id" uuid,
	CONSTRAINT "payment_settlement_lines_fee_ck" CHECK ("payment_settlement_lines"."fee_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "payment_settlements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" "payment_intent_provider" NOT NULL,
	"settled_on" date NOT NULL,
	"reference" text NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"status" "payment_settlement_status" DEFAULT 'draft' NOT NULL,
	"gross_paisa" bigint NOT NULL,
	"fee_paisa" bigint NOT NULL,
	"net_paisa" bigint NOT NULL,
	"matched_lines" integer NOT NULL,
	"exception_lines" integer NOT NULL,
	"note" text,
	"journal_entry_id" uuid,
	"created_by" uuid NOT NULL,
	"posted_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"posted_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_settlements_fee_ck" CHECK ("payment_settlements"."fee_paisa" >= 0)
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "online_pay_by" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_terminal_id_terminals_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_confirmed_by_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_intent_id_payment_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."payment_intents"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_settlement_lines" ADD CONSTRAINT "payment_settlement_lines_settlement_id_payment_settlements_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."payment_settlements"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_settlement_lines" ADD CONSTRAINT "payment_settlement_lines_intent_id_payment_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."payment_intents"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_settlement_lines" ADD CONSTRAINT "payment_settlement_lines_refund_id_payment_refunds_id_fk" FOREIGN KEY ("refund_id") REFERENCES "public"."payment_refunds"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_settlement_lines" ADD CONSTRAINT "payment_settlement_lines_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_settlements" ADD CONSTRAINT "payment_settlements_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_settlements" ADD CONSTRAINT "payment_settlements_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payment_settlements" ADD CONSTRAINT "payment_settlements_posted_by_users_id_fk" FOREIGN KEY ("posted_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_intents_provider_txn_uq" ON "payment_intents" USING btree ("provider","transaction_id") WHERE "payment_intents"."transaction_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_intents_sale_uq" ON "payment_intents" USING btree ("sale_id") WHERE "payment_intents"."purpose" = 'pos_sale' and "payment_intents"."sale_id" is not null;--> statement-breakpoint
CREATE INDEX "payment_intents_branch_created_idx" ON "payment_intents" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "payment_intents_status_expires_idx" ON "payment_intents" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "payment_intents_order_id_idx" ON "payment_intents" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "payment_intents_terminal_id_idx" ON "payment_intents" USING btree ("terminal_id");--> statement-breakpoint
CREATE INDEX "payment_intents_customer_id_idx" ON "payment_intents" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "payment_intents_confirmed_by_idx" ON "payment_intents" USING btree ("confirmed_by");--> statement-breakpoint
CREATE INDEX "payment_intents_created_by_idx" ON "payment_intents" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "payment_intents_settlement_id_idx" ON "payment_intents" USING btree ("settlement_id");--> statement-breakpoint
CREATE INDEX "payment_refunds_intent_id_idx" ON "payment_refunds" USING btree ("intent_id");--> statement-breakpoint
CREATE INDEX "payment_refunds_branch_created_idx" ON "payment_refunds" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "payment_refunds_due_idx" ON "payment_refunds" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "payment_refunds_requested_by_idx" ON "payment_refunds" USING btree ("requested_by");--> statement-breakpoint
CREATE INDEX "payment_refunds_settlement_id_idx" ON "payment_refunds" USING btree ("settlement_id");--> statement-breakpoint
CREATE INDEX "payment_refunds_sale_return_id_idx" ON "payment_refunds" USING btree ("sale_return_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_settlement_lines_no_uq" ON "payment_settlement_lines" USING btree ("settlement_id","line_no");--> statement-breakpoint
CREATE INDEX "payment_settlement_lines_intent_id_idx" ON "payment_settlement_lines" USING btree ("intent_id");--> statement-breakpoint
CREATE INDEX "payment_settlement_lines_refund_id_idx" ON "payment_settlement_lines" USING btree ("refund_id");--> statement-breakpoint
CREATE INDEX "payment_settlement_lines_branch_id_idx" ON "payment_settlement_lines" USING btree ("branch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_settlements_provider_reference_uq" ON "payment_settlements" USING btree ("provider",lower("reference"));--> statement-breakpoint
CREATE INDEX "payment_settlements_settled_on_idx" ON "payment_settlements" USING btree ("settled_on");--> statement-breakpoint
CREATE INDEX "payment_settlements_cash_account_id_idx" ON "payment_settlements" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "payment_settlements_created_by_idx" ON "payment_settlements" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "payment_settlements_posted_by_idx" ON "payment_settlements" USING btree ("posted_by");