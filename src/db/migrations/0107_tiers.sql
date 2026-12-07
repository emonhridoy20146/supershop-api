CREATE TYPE "public"."tier_change_reason" AS ENUM('upgrade', 'downgrade', 'renewal', 'manual', 'tier_closed');--> statement-breakpoint
CREATE TABLE "customer_tiers" (
	"customer_id" uuid PRIMARY KEY NOT NULL,
	"tier_id" uuid NOT NULL,
	"since" date NOT NULL,
	"valid_until" date NOT NULL,
	"qualifying_spend_paisa" bigint DEFAULT 0 NOT NULL,
	"evaluated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_tiers_dates_ck" CHECK ("customer_tiers"."valid_until" >= "customer_tiers"."since")
);
--> statement-breakpoint
CREATE TABLE "tier_history" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"from_tier_id" uuid,
	"to_tier_id" uuid,
	"reason" "tier_change_reason" NOT NULL,
	"spend_paisa" bigint DEFAULT 0 NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid
);
--> statement-breakpoint
CREATE TABLE "tiers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"rank" integer NOT NULL,
	"min_spend_paisa" bigint NOT NULL,
	"earn_multiplier_bp" integer DEFAULT 10000 NOT NULL,
	"benefits" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "tiers_values_ck" CHECK ("tiers"."rank" between 1 and 20 and "tiers"."min_spend_paisa" >= 0 and "tiers"."earn_multiplier_bp" between 10000 and 50000)
);
--> statement-breakpoint
ALTER TABLE "customer_tiers" ADD CONSTRAINT "customer_tiers_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "customer_tiers" ADD CONSTRAINT "customer_tiers_tier_id_tiers_id_fk" FOREIGN KEY ("tier_id") REFERENCES "public"."tiers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tier_history" ADD CONSTRAINT "tier_history_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tier_history" ADD CONSTRAINT "tier_history_from_tier_id_tiers_id_fk" FOREIGN KEY ("from_tier_id") REFERENCES "public"."tiers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tier_history" ADD CONSTRAINT "tier_history_to_tier_id_tiers_id_fk" FOREIGN KEY ("to_tier_id") REFERENCES "public"."tiers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tier_history" ADD CONSTRAINT "tier_history_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tiers" ADD CONSTRAINT "tiers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tiers" ADD CONSTRAINT "tiers_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "customer_tiers_tier_idx" ON "customer_tiers" USING btree ("tier_id");--> statement-breakpoint
CREATE INDEX "tier_history_customer_idx" ON "tier_history" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "tier_history_from_tier_id_idx" ON "tier_history" USING btree ("from_tier_id");--> statement-breakpoint
CREATE INDEX "tier_history_to_tier_id_idx" ON "tier_history" USING btree ("to_tier_id");--> statement-breakpoint
CREATE INDEX "tier_history_created_by_idx" ON "tier_history" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "tier_history_created_idx" ON "tier_history" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tiers_name_lower_uq" ON "tiers" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "tiers_rank_active_uq" ON "tiers" USING btree ("rank") WHERE "tiers"."is_active";--> statement-breakpoint
CREATE INDEX "tiers_created_by_idx" ON "tiers" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "tiers_updated_by_idx" ON "tiers" USING btree ("updated_by");--> statement-breakpoint
CREATE TRIGGER tier_history_append_only BEFORE UPDATE OR DELETE ON tier_history FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
