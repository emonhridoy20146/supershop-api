CREATE TYPE "public"."order_problem_kind" AS ENUM('damaged', 'missing', 'wrong_item', 'expired', 'poor_quality', 'other');--> statement-breakpoint
CREATE TYPE "public"."order_problem_remedy" AS ENUM('replacement', 'wallet', 'refund');--> statement-breakpoint
CREATE TYPE "public"."order_problem_status" AS ENUM('open', 'approved', 'rejected');--> statement-breakpoint
ALTER TYPE "public"."file_purpose" ADD VALUE 'order_problem_photo';--> statement-breakpoint
CREATE TABLE "order_problem_lines" (
	"problem_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"kind" "order_problem_kind" NOT NULL,
	"qty_milli" bigint NOT NULL,
	"approved_qty_milli" bigint,
	CONSTRAINT "order_problem_lines_problem_id_item_id_pk" PRIMARY KEY("problem_id","item_id"),
	CONSTRAINT "order_problem_lines_qty_ck" CHECK ("order_problem_lines"."qty_milli" > 0 and ("order_problem_lines"."approved_qty_milli" is null or "order_problem_lines"."approved_qty_milli" between 0 and "order_problem_lines"."qty_milli"))
);
--> statement-breakpoint
CREATE TABLE "order_problems" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"status" "order_problem_status" DEFAULT 'open' NOT NULL,
	"requested_remedy" "order_problem_remedy" NOT NULL,
	"remedy" "order_problem_remedy",
	"note" text NOT NULL,
	"fresh" boolean NOT NULL,
	"window_ends_at" timestamp with time zone NOT NULL,
	"sale_return_id" uuid,
	"replacement_order_id" uuid,
	"resolution_note" text,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_problems_resolution_ck" CHECK (("order_problems"."status" = 'open') = ("order_problems"."resolved_at" is null) and ("order_problems"."status" = 'approved') = ("order_problems"."remedy" is not null))
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "replacement_of_id" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "replacement_credit_paisa" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_problem_lines" ADD CONSTRAINT "order_problem_lines_problem_id_order_problems_id_fk" FOREIGN KEY ("problem_id") REFERENCES "public"."order_problems"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_problem_lines" ADD CONSTRAINT "order_problem_lines_item_id_order_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."order_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_problems" ADD CONSTRAINT "order_problems_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_problems" ADD CONSTRAINT "order_problems_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_problems" ADD CONSTRAINT "order_problems_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_problems" ADD CONSTRAINT "order_problems_replacement_order_id_orders_id_fk" FOREIGN KEY ("replacement_order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_problems" ADD CONSTRAINT "order_problems_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "order_problem_lines_item_id_idx" ON "order_problem_lines" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "order_problems_order_id_idx" ON "order_problems" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "order_problems_branch_status_idx" ON "order_problems" USING btree ("branch_id","status","created_at");--> statement-breakpoint
CREATE INDEX "order_problems_customer_id_idx" ON "order_problems" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "order_problems_replacement_order_id_idx" ON "order_problems" USING btree ("replacement_order_id");--> statement-breakpoint
CREATE INDEX "order_problems_resolved_by_idx" ON "order_problems" USING btree ("resolved_by");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_replacement_of_id_orders_id_fk" FOREIGN KEY ("replacement_of_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;