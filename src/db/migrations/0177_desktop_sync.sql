CREATE TYPE "public"."sync_document_type" AS ENUM('override', 'shift_open', 'cash_movement', 'customer', 'loyalty_enrolment', 'sale', 'sale_return', 'sale_void', 'customer_payment', 'pos_events', 'shift_close');--> statement-breakpoint
CREATE TYPE "public"."sync_flag_kind" AS ENUM('price_mismatch', 'total_mismatch', 'negative_stock', 'credit_over_limit', 'points_over_balance', 'product_unsellable', 'approval_not_used', 'approval_offline', 'permission_missing', 'future_time', 'time_out_of_order', 'late_upload', 'customer_merged', 'pharmacy', 'rejected', 'other');--> statement-breakpoint
CREATE TYPE "public"."sync_flag_status" AS ENUM('open', 'resolved');--> statement-breakpoint
CREATE TYPE "public"."sync_inbox_status" AS ENUM('accepted', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."sync_reject_reason" AS ENUM('payload_mismatch', 'bad_signature', 'wrong_terminal', 'unknown_user', 'invoice_number_taken', 'invoice_number_invalid', 'refused');--> statement-breakpoint
CREATE TABLE "sync_flags" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"terminal_id" uuid NOT NULL,
	"document_type" "sync_document_type" NOT NULL,
	"document_id" uuid NOT NULL,
	"document_ref" text,
	"cashier_id" uuid,
	"kind" "sync_flag_kind" NOT NULL,
	"message" text NOT NULL,
	"details" jsonb NOT NULL,
	"document_at" timestamp with time zone NOT NULL,
	"status" "sync_flag_status" DEFAULT 'open' NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	"resolution" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_flags_document_kind_uq" UNIQUE("document_id","kind"),
	CONSTRAINT "sync_flags_resolved_ck" CHECK (("sync_flags"."status" = 'resolved') = ("sync_flags"."resolved_at" is not null)
        and ("sync_flags"."resolved_at" is null) = ("sync_flags"."resolved_by" is null)
        and ("sync_flags"."resolved_at" is null) = ("sync_flags"."resolution" is null))
);
--> statement-breakpoint
CREATE TABLE "sync_horizon_samples" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sync_horizon_samples_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"taken_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seq_value" bigint NOT NULL,
	"next_xid" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_inbox" (
	"document_id" uuid PRIMARY KEY NOT NULL,
	"terminal_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"document_type" "sync_document_type" NOT NULL,
	"payload_hash" text NOT NULL,
	"cashier_id" uuid,
	"status" "sync_inbox_status" NOT NULL,
	"reason" "sync_reject_reason",
	"message" text,
	"result" jsonb NOT NULL,
	"document_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_inbox_reason_ck" CHECK (("sync_inbox"."status" = 'rejected') = ("sync_inbox"."reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "terminal_registration_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"terminal_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"voided_at" timestamp with time zone,
	"forced" boolean DEFAULT false NOT NULL,
	"reason" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "terminal_registration_codes_code_hash_uq" UNIQUE("code_hash"),
	CONSTRAINT "terminal_registration_codes_forced_ck" CHECK (not "terminal_registration_codes"."forced" or "terminal_registration_codes"."reason" is not null)
);
--> statement-breakpoint
ALTER TABLE "terminals" ADD COLUMN "device_name" text;--> statement-breakpoint
ALTER TABLE "terminals" ADD COLUMN "last_push_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "terminals" ADD COLUMN "unsent_count" integer;--> statement-breakpoint
ALTER TABLE "terminals" ADD COLUMN "oldest_unsent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "terminals" ADD COLUMN "rejected_count" integer;--> statement-breakpoint
ALTER TABLE "terminals" ADD COLUMN "clock_offset_ms" integer;--> statement-breakpoint
ALTER TABLE "terminals" ADD COLUMN "last_document_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "overrides" ADD COLUMN "method" text DEFAULT 'pin' NOT NULL;--> statement-breakpoint
ALTER TABLE "overrides" ADD COLUMN "offline" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "card_hash" text;--> statement-breakpoint
ALTER TABLE "sync_flags" ADD CONSTRAINT "sync_flags_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sync_flags" ADD CONSTRAINT "sync_flags_terminal_id_terminals_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sync_flags" ADD CONSTRAINT "sync_flags_cashier_id_users_id_fk" FOREIGN KEY ("cashier_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sync_flags" ADD CONSTRAINT "sync_flags_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sync_inbox" ADD CONSTRAINT "sync_inbox_terminal_id_terminals_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sync_inbox" ADD CONSTRAINT "sync_inbox_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sync_inbox" ADD CONSTRAINT "sync_inbox_cashier_id_users_id_fk" FOREIGN KEY ("cashier_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "terminal_registration_codes" ADD CONSTRAINT "terminal_registration_codes_terminal_id_terminals_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "terminal_registration_codes" ADD CONSTRAINT "terminal_registration_codes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "sync_flags_open_idx" ON "sync_flags" USING btree ("branch_id","created_at") WHERE "sync_flags"."status" = 'open';--> statement-breakpoint
CREATE INDEX "sync_flags_terminal_idx" ON "sync_flags" USING btree ("terminal_id","created_at");--> statement-breakpoint
CREATE INDEX "sync_flags_cashier_id_idx" ON "sync_flags" USING btree ("cashier_id");--> statement-breakpoint
CREATE INDEX "sync_flags_resolved_by_idx" ON "sync_flags" USING btree ("resolved_by");--> statement-breakpoint
CREATE INDEX "sync_horizon_samples_taken_at_idx" ON "sync_horizon_samples" USING btree ("taken_at");--> statement-breakpoint
CREATE INDEX "sync_inbox_terminal_idx" ON "sync_inbox" USING btree ("terminal_id","received_at");--> statement-breakpoint
CREATE INDEX "sync_inbox_branch_idx" ON "sync_inbox" USING btree ("branch_id","received_at");--> statement-breakpoint
CREATE INDEX "sync_inbox_cashier_id_idx" ON "sync_inbox" USING btree ("cashier_id");--> statement-breakpoint
CREATE INDEX "sync_inbox_rejected_idx" ON "sync_inbox" USING btree ("terminal_id") WHERE "sync_inbox"."status" = 'rejected';--> statement-breakpoint
CREATE INDEX "terminal_registration_codes_terminal_idx" ON "terminal_registration_codes" USING btree ("terminal_id","created_at");--> statement-breakpoint
CREATE INDEX "terminal_registration_codes_created_by_idx" ON "terminal_registration_codes" USING btree ("created_by");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_card_hash_uq" UNIQUE("card_hash");--> statement-breakpoint
ALTER TABLE "overrides" ADD CONSTRAINT "overrides_method_ck" CHECK ("overrides"."method" in ('pin', 'card'));--> statement-breakpoint
-- docs/08 §4 (D-252): the change feed reads each pulled table by sync_version.
CREATE INDEX IF NOT EXISTS "barcodes_sync_version_idx" ON "barcodes" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "branches_sync_version_idx" ON "branches" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "brands_sync_version_idx" ON "brands" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bundle_components_sync_version_idx" ON "bundle_components" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "business_sync_version_idx" ON "business" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "categories_sync_version_idx" ON "categories" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "coupons_sync_version_idx" ON "coupons" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "credit_accounts_sync_version_idx" ON "credit_accounts" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_groups_sync_version_idx" ON "customer_groups" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_points_sync_version_idx" ON "customer_points" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_store_credit_sync_version_idx" ON "customer_store_credit" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customers_sync_version_idx" ON "customers" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "government_prices_sync_version_idx" ON "government_prices" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "price_group_prices_sync_version_idx" ON "price_group_prices" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "price_groups_sync_version_idx" ON "price_groups" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "price_tiers_sync_version_idx" ON "price_tiers" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "products_sync_version_idx" ON "products" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "promotions_sync_version_idx" ON "promotions" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_limits_sync_version_idx" ON "purchase_limits" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "roles_sync_version_idx" ON "roles" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "settings_sync_version_idx" ON "settings" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "terminals_sync_version_idx" ON "terminals" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "units_sync_version_idx" ON "units" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "users_sync_version_idx" ON "users" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "variant_branch_sync_version_idx" ON "variant_branch" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "variant_packs_sync_version_idx" ON "variant_packs" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "variants_sync_version_idx" ON "variants" USING btree ("sync_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_levels_branch_sync_version_idx" ON "stock_levels" USING btree ("branch_id","sync_version");--> statement-breakpoint
-- docs/08 §5 (D-252): the idempotency record of pushed documents never changes.
CREATE TRIGGER "sync_inbox_append_only" BEFORE UPDATE OR DELETE ON "sync_inbox" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
-- Review flags are resolved, never removed.
CREATE TRIGGER "sync_flags_no_delete" BEFORE DELETE ON "sync_flags" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
-- docs/08 §4 (D-252): the writing transaction takes its id before its version, so the change
-- feed's horizon samples (sync_horizon_samples) can tell when every lower version has ended.
CREATE OR REPLACE FUNCTION set_sync_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_current_xact_id();
  NEW.sync_version := nextval('sync_version_seq');
  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- What prices a customer at the till (tier, company price list, loyalty consent) sends the
-- customer again.
CREATE TRIGGER customer_tiers_touch_customer AFTER INSERT OR UPDATE OR DELETE ON customer_tiers
  FOR EACH ROW EXECUTE FUNCTION touch_parent_sync_version('customers', 'customer_id');
--> statement-breakpoint
CREATE TRIGGER business_customers_touch_customer AFTER INSERT OR UPDATE OR DELETE ON business_customers
  FOR EACH ROW EXECUTE FUNCTION touch_parent_sync_version('customers', 'customer_id');
--> statement-breakpoint
CREATE TRIGGER customer_consents_touch_customer AFTER INSERT ON customer_consents
  FOR EACH ROW EXECUTE FUNCTION touch_parent_sync_version('customers', 'customer_id');
