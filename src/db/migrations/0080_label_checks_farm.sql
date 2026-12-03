CREATE TYPE "public"."farm_grade" AS ENUM('A', 'B', 'C');--> statement-breakpoint
CREATE TABLE "goods_receipt_label_checks" (
	"goods_receipt_item_id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"mrp_paisa" bigint,
	"mfg_date" date,
	"expiry_date" date,
	"bsti_no" text,
	"bfsa_no" text,
	"note" text,
	"issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"checked_by" uuid NOT NULL,
	CONSTRAINT "goods_receipt_label_checks_mrp_ck" CHECK ("goods_receipt_label_checks"."mrp_paisa" is null or "goods_receipt_label_checks"."mrp_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "farm_benchmark_prices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"price_date" date NOT NULL,
	"price_paisa" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "farm_benchmark_prices_uq" UNIQUE("branch_id","variant_id","price_date"),
	CONSTRAINT "farm_benchmark_prices_price_ck" CHECK ("farm_benchmark_prices"."price_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "farm_collection_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"collection_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"variant_id" uuid NOT NULL,
	"grade" "farm_grade" NOT NULL,
	"qty_milli" bigint NOT NULL,
	"benchmark_paisa" bigint NOT NULL,
	"grade_factor_bp" integer NOT NULL,
	"unit_price_paisa" bigint NOT NULL,
	"line_total_paisa" bigint NOT NULL,
	CONSTRAINT "farm_collection_lines_uq" UNIQUE("collection_id","line_no"),
	CONSTRAINT "farm_collection_lines_qty_ck" CHECK ("farm_collection_lines"."qty_milli" > 0)
);
--> statement-breakpoint
CREATE TABLE "farm_collections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"collected_on" date NOT NULL,
	"goods_receipt_id" uuid NOT NULL,
	"total_paisa" bigint NOT NULL,
	"payout_id" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "farm_collections_receipt_uq" UNIQUE("goods_receipt_id"),
	CONSTRAINT "farm_collections_total_ck" CHECK ("farm_collections"."total_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "farm_payout_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"payout_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"supplier_payment_id" uuid NOT NULL,
	"wallet_provider" text NOT NULL,
	"wallet_number" text NOT NULL,
	CONSTRAINT "farm_payout_lines_payment_uq" UNIQUE("supplier_payment_id"),
	CONSTRAINT "farm_payout_lines_uq" UNIQUE("payout_id","supplier_id"),
	CONSTRAINT "farm_payout_lines_amount_ck" CHECK ("farm_payout_lines"."amount_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "farm_payouts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"paid_on" date NOT NULL,
	"reference" text NOT NULL,
	"total_paisa" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "farm_payouts_total_ck" CHECK ("farm_payouts"."total_paisa" > 0)
);
--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "is_farmer" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "nid_no" text;--> statement-breakpoint
ALTER TABLE "goods_receipt_label_checks" ADD CONSTRAINT "goods_receipt_label_checks_goods_receipt_item_id_goods_receipt_items_id_fk" FOREIGN KEY ("goods_receipt_item_id") REFERENCES "public"."goods_receipt_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "goods_receipt_label_checks" ADD CONSTRAINT "goods_receipt_label_checks_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "goods_receipt_label_checks" ADD CONSTRAINT "goods_receipt_label_checks_checked_by_users_id_fk" FOREIGN KEY ("checked_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_benchmark_prices" ADD CONSTRAINT "farm_benchmark_prices_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_benchmark_prices" ADD CONSTRAINT "farm_benchmark_prices_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_benchmark_prices" ADD CONSTRAINT "farm_benchmark_prices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_collection_lines" ADD CONSTRAINT "farm_collection_lines_collection_id_farm_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."farm_collections"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_collection_lines" ADD CONSTRAINT "farm_collection_lines_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_collections" ADD CONSTRAINT "farm_collections_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_collections" ADD CONSTRAINT "farm_collections_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_collections" ADD CONSTRAINT "farm_collections_payout_id_farm_payouts_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."farm_payouts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_collections" ADD CONSTRAINT "farm_collections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_payout_lines" ADD CONSTRAINT "farm_payout_lines_payout_id_farm_payouts_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."farm_payouts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_payout_lines" ADD CONSTRAINT "farm_payout_lines_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_payouts" ADD CONSTRAINT "farm_payouts_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_payouts" ADD CONSTRAINT "farm_payouts_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "farm_payouts" ADD CONSTRAINT "farm_payouts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "goods_receipt_label_checks_branch_id_idx" ON "goods_receipt_label_checks" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "goods_receipt_label_checks_checked_by_idx" ON "goods_receipt_label_checks" USING btree ("checked_by");--> statement-breakpoint
CREATE INDEX "farm_benchmark_prices_variant_id_idx" ON "farm_benchmark_prices" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "farm_benchmark_prices_created_by_idx" ON "farm_benchmark_prices" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "farm_collection_lines_variant_id_idx" ON "farm_collection_lines" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "farm_collections_branch_day_idx" ON "farm_collections" USING btree ("branch_id","collected_on");--> statement-breakpoint
CREATE INDEX "farm_collections_supplier_id_idx" ON "farm_collections" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "farm_collections_payout_id_idx" ON "farm_collections" USING btree ("payout_id");--> statement-breakpoint
CREATE INDEX "farm_collections_created_by_idx" ON "farm_collections" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "farm_payout_lines_supplier_id_idx" ON "farm_payout_lines" USING btree ("supplier_id");--> statement-breakpoint
CREATE INDEX "farm_payouts_branch_id_idx" ON "farm_payouts" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "farm_payouts_cash_account_id_idx" ON "farm_payouts" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "farm_payouts_created_by_idx" ON "farm_payouts" USING btree ("created_by");