CREATE TYPE "public"."allocation_plan_status" AS ENUM('draft', 'released', 'cancelled');--> statement-breakpoint
CREATE TABLE "allocation_plan_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"plan_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"variant_id" uuid NOT NULL,
	"to_branch_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"transfer_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "allocation_plan_lines_line_uq" UNIQUE("plan_id","line_no"),
	CONSTRAINT "allocation_plan_lines_target_uq" UNIQUE("plan_id","variant_id","to_branch_id"),
	CONSTRAINT "allocation_plan_lines_qty_ck" CHECK ("allocation_plan_lines"."qty_milli" > 0)
);
--> statement-breakpoint
CREATE TABLE "allocation_plans" (
	"id" uuid PRIMARY KEY NOT NULL,
	"source_branch_id" uuid NOT NULL,
	"status" "allocation_plan_status" DEFAULT 'draft' NOT NULL,
	"notes" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"released_by" uuid
);
--> statement-breakpoint
CREATE TABLE "otb_budgets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"period" text NOT NULL,
	"branch_id" uuid,
	"category_id" uuid,
	"budget_paisa" bigint NOT NULL,
	"notes" text,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "otb_budgets_period_ck" CHECK ("otb_budgets"."period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "otb_budgets_amount_ck" CHECK ("otb_budgets"."budget_paisa" > 0)
);
--> statement-breakpoint
ALTER TABLE "allocation_plan_lines" ADD CONSTRAINT "allocation_plan_lines_plan_id_allocation_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."allocation_plans"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "allocation_plan_lines" ADD CONSTRAINT "allocation_plan_lines_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "allocation_plan_lines" ADD CONSTRAINT "allocation_plan_lines_to_branch_id_branches_id_fk" FOREIGN KEY ("to_branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "allocation_plan_lines" ADD CONSTRAINT "allocation_plan_lines_transfer_id_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transfers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "allocation_plans" ADD CONSTRAINT "allocation_plans_source_branch_id_branches_id_fk" FOREIGN KEY ("source_branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "allocation_plans" ADD CONSTRAINT "allocation_plans_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "allocation_plans" ADD CONSTRAINT "allocation_plans_released_by_users_id_fk" FOREIGN KEY ("released_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "otb_budgets" ADD CONSTRAINT "otb_budgets_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "otb_budgets" ADD CONSTRAINT "otb_budgets_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "otb_budgets" ADD CONSTRAINT "otb_budgets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "otb_budgets" ADD CONSTRAINT "otb_budgets_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "allocation_plan_lines_variant_id_idx" ON "allocation_plan_lines" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "allocation_plan_lines_to_branch_id_idx" ON "allocation_plan_lines" USING btree ("to_branch_id");--> statement-breakpoint
CREATE INDEX "allocation_plan_lines_transfer_id_idx" ON "allocation_plan_lines" USING btree ("transfer_id");--> statement-breakpoint
CREATE INDEX "allocation_plans_source_idx" ON "allocation_plans" USING btree ("source_branch_id","created_at");--> statement-breakpoint
CREATE INDEX "allocation_plans_created_by_idx" ON "allocation_plans" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "allocation_plans_released_by_idx" ON "allocation_plans" USING btree ("released_by");--> statement-breakpoint
CREATE UNIQUE INDEX "otb_budgets_scope_uq" ON "otb_budgets" USING btree ("period",coalesce("branch_id", '00000000-0000-0000-0000-000000000000'::uuid),coalesce("category_id", '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
CREATE INDEX "otb_budgets_branch_id_idx" ON "otb_budgets" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "otb_budgets_category_id_idx" ON "otb_budgets" USING btree ("category_id");--> statement-breakpoint
CREATE INDEX "otb_budgets_created_by_idx" ON "otb_budgets" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "otb_budgets_updated_by_idx" ON "otb_budgets" USING btree ("updated_by");