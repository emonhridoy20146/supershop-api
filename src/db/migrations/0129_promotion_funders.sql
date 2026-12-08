CREATE TYPE "public"."promotion_funder_kind" AS ENUM('bank', 'mfs');--> statement-breakpoint
CREATE TABLE "promotion_funders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"kind" "promotion_funder_kind" NOT NULL,
	"contact_name" text,
	"phone" text,
	"claim_email" text,
	"card_bin_prefixes" text[] DEFAULT '{}'::text[] NOT NULL,
	"accepts_reward_points" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "promotion_funders_code_uq" UNIQUE("code"),
	CONSTRAINT "promotion_funders_bank_only_ck" CHECK ("promotion_funders"."kind" = 'bank' or (cardinality("promotion_funders"."card_bin_prefixes") = 0 and not "promotion_funders"."accepts_reward_points"))
);
--> statement-breakpoint
ALTER TABLE "promotions" ADD COLUMN "funder_campaign_cap_paisa" bigint;--> statement-breakpoint
ALTER TABLE "promotions" ADD COLUMN "funder_per_customer_cap_paisa" bigint;--> statement-breakpoint
ALTER TABLE "sale_payments" ADD COLUMN "funder_id" uuid;--> statement-breakpoint
ALTER TABLE "promotion_funders" ADD CONSTRAINT "promotion_funders_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "promotion_funders" ADD CONSTRAINT "promotion_funders_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "promotion_funders_created_by_idx" ON "promotion_funders" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "promotion_funders_updated_by_idx" ON "promotion_funders" USING btree ("updated_by");--> statement-breakpoint
ALTER TABLE "promotions" ADD CONSTRAINT "promotions_funder_caps_ck" CHECK (("promotions"."funder_campaign_cap_paisa" is null or "promotions"."funder_campaign_cap_paisa" > 0) and ("promotions"."funder_per_customer_cap_paisa" is null or "promotions"."funder_per_customer_cap_paisa" > 0));