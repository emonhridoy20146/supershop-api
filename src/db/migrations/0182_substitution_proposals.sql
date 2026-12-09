CREATE TYPE "public"."substitution_proposal_status" AS ENUM('pending', 'approved', 'declined', 'expired');--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'order_substitution' BEFORE 'marketing_message';--> statement-breakpoint
CREATE TABLE "substitution_proposals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"order_item_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"status" "substitution_proposal_status" DEFAULT 'pending' NOT NULL,
	"proposed_by" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "substitution_proposals_qty_ck" CHECK ("substitution_proposals"."qty_milli" > 0),
	CONSTRAINT "substitution_proposals_answered_ck" CHECK (("substitution_proposals"."status" in ('approved', 'declined')) = ("substitution_proposals"."answered_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "substitution_proposals" ADD CONSTRAINT "substitution_proposals_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "substitution_proposals" ADD CONSTRAINT "substitution_proposals_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "substitution_proposals" ADD CONSTRAINT "substitution_proposals_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "substitution_proposals" ADD CONSTRAINT "substitution_proposals_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "substitution_proposals" ADD CONSTRAINT "substitution_proposals_proposed_by_users_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "substitution_proposals_order_idx" ON "substitution_proposals" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE INDEX "substitution_proposals_item_idx" ON "substitution_proposals" USING btree ("order_item_id");--> statement-breakpoint
CREATE INDEX "substitution_proposals_branch_id_idx" ON "substitution_proposals" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "substitution_proposals_variant_id_idx" ON "substitution_proposals" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "substitution_proposals_proposed_by_idx" ON "substitution_proposals" USING btree ("proposed_by");