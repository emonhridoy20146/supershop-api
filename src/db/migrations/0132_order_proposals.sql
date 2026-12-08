CREATE TYPE "public"."order_proposal_decision" AS ENUM('auto', 'pending', 'accepted', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."order_proposal_status" AS ENUM('open', 'converted', 'cancelled');--> statement-breakpoint
CREATE TABLE "order_proposal_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"proposal_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"variant_id" uuid NOT NULL,
	"supplier_id" uuid,
	"on_hand_milli" bigint NOT NULL,
	"on_order_milli" bigint NOT NULL,
	"daily_sales_milli" bigint NOT NULL,
	"daily_source" text NOT NULL,
	"history_daily_milli" bigint NOT NULL,
	"lead_time_days" integer NOT NULL,
	"safety_stock_milli" bigint NOT NULL,
	"suggested_qty_milli" bigint NOT NULL,
	"shelf_life_cap_milli" bigint,
	"waste_bp" integer NOT NULL,
	"markdowns" integer NOT NULL,
	"feedback_bp" integer NOT NULL,
	"proposed_qty_milli" bigint NOT NULL,
	"pack_factor_milli" bigint,
	"min_order_milli" bigint,
	"pack_id" uuid,
	"last_cost_paisa" bigint,
	"exceptions" text[] NOT NULL,
	"decision" "order_proposal_decision" NOT NULL,
	"final_qty_milli" bigint,
	"note" text,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"purchase_order_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_proposal_lines_line_uq" UNIQUE("proposal_id","line_no"),
	CONSTRAINT "order_proposal_lines_variant_uq" UNIQUE("proposal_id","variant_id"),
	CONSTRAINT "order_proposal_lines_qty_ck" CHECK ("order_proposal_lines"."proposed_qty_milli" >= 0 and ("order_proposal_lines"."final_qty_milli" is null or "order_proposal_lines"."final_qty_milli" > 0)),
	CONSTRAINT "order_proposal_lines_decision_ck" CHECK (("order_proposal_lines"."decision" = 'pending') = (cardinality("order_proposal_lines"."exceptions") > 0 and "order_proposal_lines"."decided_at" is null))
);
--> statement-breakpoint
CREATE TABLE "order_proposals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"supplier_id" uuid,
	"status" "order_proposal_status" DEFAULT 'open' NOT NULL,
	"settings" jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"converted_at" timestamp with time zone,
	"converted_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "price_changes" ADD COLUMN "is_markdown" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "order_proposal_lines" ADD CONSTRAINT "order_proposal_lines_proposal_id_order_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."order_proposals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_proposal_lines" ADD CONSTRAINT "order_proposal_lines_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_proposal_lines" ADD CONSTRAINT "order_proposal_lines_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_proposal_lines" ADD CONSTRAINT "order_proposal_lines_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_proposal_lines" ADD CONSTRAINT "order_proposal_lines_purchase_order_id_purchase_orders_id_fk" FOREIGN KEY ("purchase_order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_proposals" ADD CONSTRAINT "order_proposals_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_proposals" ADD CONSTRAINT "order_proposals_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_proposals" ADD CONSTRAINT "order_proposals_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_proposals" ADD CONSTRAINT "order_proposals_converted_by_users_id_fk" FOREIGN KEY ("converted_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "order_proposal_lines_variant_id_idx" ON "order_proposal_lines" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "order_proposal_lines_supplier_id_idx" ON "order_proposal_lines" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "order_proposal_lines_decided_by_idx" ON "order_proposal_lines" USING btree ("decided_by");--> statement-breakpoint
CREATE INDEX "order_proposal_lines_purchase_order_id_idx" ON "order_proposal_lines" USING btree ("purchase_order_id");--> statement-breakpoint
CREATE INDEX "order_proposals_branch_idx" ON "order_proposals" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "order_proposals_supplier_id_idx" ON "order_proposals" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "order_proposals_created_by_idx" ON "order_proposals" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "order_proposals_converted_by_idx" ON "order_proposals" USING btree ("converted_by");