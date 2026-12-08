CREATE TYPE "public"."change_credit_target" AS ENUM('wallet', 'points');--> statement-breakpoint
CREATE TYPE "public"."receipt_capture_status" AS ENUM('open', 'captured', 'used', 'expired');--> statement-breakpoint
CREATE TYPE "public"."rounding_entry_kind" AS ENUM('sale_rounding', 'return_rounding', 'change_to_wallet', 'change_to_points');--> statement-breakpoint
ALTER TYPE "public"."points_entry_type" ADD VALUE 'change';--> statement-breakpoint
ALTER TYPE "public"."store_credit_entry_type" ADD VALUE 'change';--> statement-breakpoint
CREATE TABLE "receipt_captures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"terminal_id" uuid,
	"token_hash" text NOT NULL,
	"status" "receipt_capture_status" DEFAULT 'open' NOT NULL,
	"channel" text,
	"phone" text,
	"email" text,
	"expires_at" timestamp with time zone NOT NULL,
	"captured_at" timestamp with time zone,
	"used_at" timestamp with time zone,
	"sale_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipt_captures_token_hash_uq" UNIQUE("token_hash"),
	CONSTRAINT "receipt_captures_channel_ck" CHECK ("receipt_captures"."channel" is null or "receipt_captures"."channel" in ('whatsapp', 'email', 'sms')),
	CONSTRAINT "receipt_captures_captured_ck" CHECK (("receipt_captures"."status" = 'open') = ("receipt_captures"."captured_at" is null) or "receipt_captures"."status" = 'expired')
);
--> statement-breakpoint
CREATE TABLE "rounding_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" "rounding_entry_kind" NOT NULL,
	"branch_id" uuid NOT NULL,
	"business_date" date NOT NULL,
	"shift_id" uuid,
	"sale_id" uuid,
	"sale_sold_at" timestamp with time zone,
	"sale_return_id" uuid,
	"customer_id" uuid,
	"amount_paisa" bigint NOT NULL,
	"points" integer,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rounding_entries_amount_ck" CHECK ("rounding_entries"."amount_paisa" <> 0),
	CONSTRAINT "rounding_entries_source_ck" CHECK (("rounding_entries"."sale_id" is null) = ("rounding_entries"."sale_sold_at" is null) and ("rounding_entries"."sale_id" is not null or "rounding_entries"."sale_return_id" is not null)),
	CONSTRAINT "rounding_entries_change_ck" CHECK ("rounding_entries"."kind" not in ('change_to_wallet', 'change_to_points') or ("rounding_entries"."amount_paisa" > 0 and "rounding_entries"."customer_id" is not null)),
	CONSTRAINT "rounding_entries_points_ck" CHECK (("rounding_entries"."points" is not null) = ("rounding_entries"."kind" = 'change_to_points'))
);
--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "change_credit_to" "change_credit_target";--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "change_credit_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "change_credit_points" integer;--> statement-breakpoint
ALTER TABLE "receipt_captures" ADD CONSTRAINT "receipt_captures_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "receipt_captures" ADD CONSTRAINT "receipt_captures_terminal_id_terminals_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "receipt_captures" ADD CONSTRAINT "receipt_captures_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rounding_entries" ADD CONSTRAINT "rounding_entries_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rounding_entries" ADD CONSTRAINT "rounding_entries_shift_id_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."shifts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rounding_entries" ADD CONSTRAINT "rounding_entries_sale_return_id_sale_returns_id_fk" FOREIGN KEY ("sale_return_id") REFERENCES "public"."sale_returns"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rounding_entries" ADD CONSTRAINT "rounding_entries_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rounding_entries" ADD CONSTRAINT "rounding_entries_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rounding_entries" ADD CONSTRAINT "rounding_entries_sale_fk" FOREIGN KEY ("sale_id","sale_sold_at") REFERENCES "public"."sales"("id","sold_at") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "receipt_captures_branch_idx" ON "receipt_captures" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "receipt_captures_terminal_id_idx" ON "receipt_captures" USING btree ("terminal_id");--> statement-breakpoint
CREATE INDEX "receipt_captures_created_by_idx" ON "receipt_captures" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "rounding_entries_branch_idx" ON "rounding_entries" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "rounding_entries_shift_id_idx" ON "rounding_entries" USING btree ("shift_id");--> statement-breakpoint
CREATE INDEX "rounding_entries_sale_idx" ON "rounding_entries" USING btree ("sale_id");--> statement-breakpoint
CREATE INDEX "rounding_entries_sale_return_id_idx" ON "rounding_entries" USING btree ("sale_return_id");--> statement-breakpoint
CREATE INDEX "rounding_entries_customer_id_idx" ON "rounding_entries" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "rounding_entries_created_by_idx" ON "rounding_entries" USING btree ("created_by");--> statement-breakpoint
ALTER TABLE "sales" ADD CONSTRAINT "sales_change_credit_ck" CHECK (("change_credit_to" is null) = ("change_credit_paisa" = 0) and "change_credit_paisa" >= 0 and "change_credit_paisa" <= "change_paisa" and ("change_credit_points" is not null) = ("change_credit_to" = 'points'));
CREATE TRIGGER "rounding_entries_append_only" BEFORE UPDATE OR DELETE ON "rounding_entries" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
