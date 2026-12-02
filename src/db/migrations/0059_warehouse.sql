CREATE TYPE "public"."branch_type" AS ENUM('store', 'warehouse');--> statement-breakpoint
CREATE TYPE "public"."abc_class" AS ENUM('A', 'B', 'C');--> statement-breakpoint
CREATE TYPE "public"."pick_list_ref_type" AS ENUM('transfer', 'b2b_order', 'online_order');--> statement-breakpoint
CREATE TYPE "public"."pick_list_status" AS ENUM('open', 'picking', 'picked', 'packed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."putaway_status" AS ENUM('open', 'done', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."quality_result" AS ENUM('accept', 'reject', 'quarantine');--> statement-breakpoint
CREATE TYPE "public"."replenishment_source" AS ENUM('auto', 'manual');--> statement-breakpoint
CREATE TYPE "public"."replenishment_status" AS ENUM('draft', 'requested', 'approved', 'picking', 'dispatched', 'received', 'rejected', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."serial_status" AS ENUM('in_stock', 'sold', 'returned', 'scrapped', 'in_transit');--> statement-breakpoint
CREATE TYPE "public"."shipment_status" AS ENUM('packed', 'dispatched', 'received', 'received_with_discrepancy');--> statement-breakpoint
CREATE TYPE "public"."vehicle_type" AS ENUM('van', 'truck', 'pickup', 'motorcycle', 'rickshaw_van', 'other');--> statement-breakpoint
CREATE TABLE "bin_movements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bin_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"batch_id" uuid,
	"qty_milli" bigint NOT NULL,
	"ref_type" text NOT NULL,
	"ref_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "bin_movements_qty_ck" CHECK ("bin_movements"."qty_milli" <> 0)
);
--> statement-breakpoint
CREATE TABLE "bin_stock" (
	"id" uuid PRIMARY KEY NOT NULL,
	"bin_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"batch_id" uuid,
	"qty_milli" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bin_stock_qty_ck" CHECK ("bin_stock"."qty_milli" >= 0)
);
--> statement-breakpoint
CREATE TABLE "bins" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"location_id" uuid NOT NULL,
	"code" text NOT NULL,
	"zone" text NOT NULL,
	"aisle" text,
	"rack" text,
	"shelf" text,
	"capacity_milli" bigint,
	"is_pickable" boolean DEFAULT true NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "bins_branch_code_uq" UNIQUE("branch_id","code"),
	CONSTRAINT "bins_code_ck" CHECK ("bins"."code" ~ '^[A-Z0-9][A-Z0-9-]{0,23}$'),
	CONSTRAINT "bins_capacity_ck" CHECK ("bins"."capacity_milli" is null or "bins"."capacity_milli" > 0)
);
--> statement-breakpoint
CREATE TABLE "count_plans" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"abc_class" "abc_class" NOT NULL,
	"frequency_days" integer NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "count_plans_branch_class_uq" UNIQUE("branch_id","abc_class"),
	CONSTRAINT "count_plans_frequency_ck" CHECK ("count_plans"."frequency_days" between 1 and 366)
);
--> statement-breakpoint
CREATE TABLE "pick_list_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"pick_list_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"variant_id" uuid NOT NULL,
	"batch_id" uuid,
	"bin_id" uuid,
	"qty_milli" bigint NOT NULL,
	"picked_milli" bigint,
	"picked_by" uuid,
	"picked_at" timestamp with time zone,
	CONSTRAINT "pick_list_items_line_uq" UNIQUE("pick_list_id","line_no"),
	CONSTRAINT "pick_list_items_qty_ck" CHECK ("pick_list_items"."qty_milli" > 0 and ("pick_list_items"."picked_milli" is null or "pick_list_items"."picked_milli" >= 0))
);
--> statement-breakpoint
CREATE TABLE "pick_lists" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"wave_no" integer,
	"ref_type" "pick_list_ref_type" NOT NULL,
	"ref_id" uuid NOT NULL,
	"status" "pick_list_status" DEFAULT 'open' NOT NULL,
	"assigned_to" uuid,
	"picked_at" timestamp with time zone,
	"packed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "pick_lists_number_uq" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "putaway_tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"goods_receipt_item_id" uuid,
	"ref_type" text,
	"ref_id" uuid,
	"variant_id" uuid NOT NULL,
	"batch_id" uuid,
	"qty_milli" bigint NOT NULL,
	"suggested_bin_id" uuid,
	"done_bin_id" uuid,
	"status" "putaway_status" DEFAULT 'open' NOT NULL,
	"done_at" timestamp with time zone,
	"done_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "putaway_tasks_qty_ck" CHECK ("putaway_tasks"."qty_milli" > 0),
	CONSTRAINT "putaway_tasks_done_ck" CHECK (("putaway_tasks"."status" = 'done') = ("putaway_tasks"."done_bin_id" is not null and "putaway_tasks"."done_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "quality_checks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"goods_receipt_item_id" uuid NOT NULL,
	"result" "quality_result" NOT NULL,
	"qty_milli" bigint NOT NULL,
	"reason" text,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"checked_by" uuid NOT NULL,
	"released_at" timestamp with time zone,
	"released_by" uuid,
	"release_note" text,
	CONSTRAINT "quality_checks_qty_ck" CHECK ("quality_checks"."qty_milli" > 0),
	CONSTRAINT "quality_checks_reason_ck" CHECK ("quality_checks"."result" = 'accept' or nullif(btrim("quality_checks"."reason"), '') is not null),
	CONSTRAINT "quality_checks_release_ck" CHECK ("quality_checks"."released_at" is null or "quality_checks"."result" = 'quarantine')
);
--> statement-breakpoint
CREATE TABLE "replenishment_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"requested_milli" bigint NOT NULL,
	"approved_milli" bigint,
	"reason" text,
	CONSTRAINT "replenishment_items_variant_uq" UNIQUE("request_id","variant_id"),
	CONSTRAINT "replenishment_items_qty_ck" CHECK ("replenishment_items"."requested_milli" > 0 and ("replenishment_items"."approved_milli" is null or "replenishment_items"."approved_milli" >= 0))
);
--> statement-breakpoint
CREATE TABLE "replenishment_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text,
	"from_branch_id" uuid NOT NULL,
	"to_branch_id" uuid NOT NULL,
	"status" "replenishment_status" DEFAULT 'draft' NOT NULL,
	"source" "replenishment_source" NOT NULL,
	"transfer_id" uuid,
	"note" text,
	"requested_at" timestamp with time zone,
	"requested_by" uuid,
	"approved_at" timestamp with time zone,
	"approved_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "replenishment_requests_number_uq" UNIQUE("number"),
	CONSTRAINT "replenishment_requests_branches_ck" CHECK ("replenishment_requests"."from_branch_id" <> "replenishment_requests"."to_branch_id")
);
--> statement-breakpoint
CREATE TABLE "serials" (
	"id" uuid PRIMARY KEY NOT NULL,
	"variant_id" uuid NOT NULL,
	"serial_no" text NOT NULL,
	"status" serial_status DEFAULT 'in_stock' NOT NULL,
	"branch_id" uuid NOT NULL,
	"goods_receipt_item_id" uuid,
	"sale_item_id" uuid,
	"sale_sold_at" timestamp with time zone,
	"sold_on" date,
	"warranty_until" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "serials_variant_serial_uq" UNIQUE("variant_id","serial_no"),
	CONSTRAINT "serials_sale_ck" CHECK (("serials"."sale_item_id" is null) = ("serials"."sale_sold_at" is null)),
	CONSTRAINT "serials_no_ck" CHECK (btrim("serials"."serial_no") <> '')
);
--> statement-breakpoint
CREATE TABLE "shipment_discrepancies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"shipment_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"batch_id" uuid,
	"expected_milli" bigint NOT NULL,
	"received_milli" bigint NOT NULL,
	"damaged_milli" bigint DEFAULT 0 NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "shipment_discrepancies_qty_ck" CHECK ("shipment_discrepancies"."expected_milli" >= 0 and "shipment_discrepancies"."received_milli" >= 0 and "shipment_discrepancies"."damaged_milli" >= 0)
);
--> statement-breakpoint
CREATE TABLE "shipments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"from_branch_id" uuid NOT NULL,
	"to_branch_id" uuid NOT NULL,
	"transfer_id" uuid,
	"ref_type" text,
	"ref_id" uuid,
	"vehicle_id" uuid,
	"driver_id" uuid,
	"driver_name" text,
	"driver_phone" text,
	"gate_pass_no" text,
	"cross_dock" boolean DEFAULT false NOT NULL,
	"status" "shipment_status" DEFAULT 'packed' NOT NULL,
	"dispatched_at" timestamp with time zone,
	"dispatched_by" uuid,
	"received_at" timestamp with time zone,
	"received_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shipments_number_uq" UNIQUE("number"),
	CONSTRAINT "shipments_gate_pass_no_uq" UNIQUE("gate_pass_no"),
	CONSTRAINT "shipments_branches_ck" CHECK ("shipments"."from_branch_id" <> "shipments"."to_branch_id")
);
--> statement-breakpoint
CREATE TABLE "vehicles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"reg_no" text NOT NULL,
	"type" "vehicle_type" NOT NULL,
	"capacity_kg" integer,
	"branch_id" uuid,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vehicles_reg_no_uq" UNIQUE("reg_no"),
	CONSTRAINT "vehicles_capacity_ck" CHECK ("vehicles"."capacity_kg" is null or "vehicles"."capacity_kg" > 0)
);
--> statement-breakpoint
ALTER TABLE "branches" ADD COLUMN "type" "branch_type" DEFAULT 'store' NOT NULL;--> statement-breakpoint
ALTER TABLE "bin_movements" ADD CONSTRAINT "bin_movements_bin_id_bins_id_fk" FOREIGN KEY ("bin_id") REFERENCES "public"."bins"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bin_movements" ADD CONSTRAINT "bin_movements_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bin_movements" ADD CONSTRAINT "bin_movements_batch_id_stock_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."stock_batches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bin_movements" ADD CONSTRAINT "bin_movements_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bin_stock" ADD CONSTRAINT "bin_stock_bin_id_bins_id_fk" FOREIGN KEY ("bin_id") REFERENCES "public"."bins"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bin_stock" ADD CONSTRAINT "bin_stock_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bin_stock" ADD CONSTRAINT "bin_stock_batch_id_stock_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."stock_batches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bins" ADD CONSTRAINT "bins_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bins" ADD CONSTRAINT "bins_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bins" ADD CONSTRAINT "bins_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "bins" ADD CONSTRAINT "bins_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "count_plans" ADD CONSTRAINT "count_plans_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pick_list_items" ADD CONSTRAINT "pick_list_items_pick_list_id_pick_lists_id_fk" FOREIGN KEY ("pick_list_id") REFERENCES "public"."pick_lists"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pick_list_items" ADD CONSTRAINT "pick_list_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pick_list_items" ADD CONSTRAINT "pick_list_items_batch_id_stock_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."stock_batches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pick_list_items" ADD CONSTRAINT "pick_list_items_bin_id_bins_id_fk" FOREIGN KEY ("bin_id") REFERENCES "public"."bins"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pick_list_items" ADD CONSTRAINT "pick_list_items_picked_by_users_id_fk" FOREIGN KEY ("picked_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pick_lists" ADD CONSTRAINT "pick_lists_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pick_lists" ADD CONSTRAINT "pick_lists_assigned_to_users_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pick_lists" ADD CONSTRAINT "pick_lists_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "putaway_tasks" ADD CONSTRAINT "putaway_tasks_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "putaway_tasks" ADD CONSTRAINT "putaway_tasks_goods_receipt_item_id_goods_receipt_items_id_fk" FOREIGN KEY ("goods_receipt_item_id") REFERENCES "public"."goods_receipt_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "putaway_tasks" ADD CONSTRAINT "putaway_tasks_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "putaway_tasks" ADD CONSTRAINT "putaway_tasks_batch_id_stock_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."stock_batches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "putaway_tasks" ADD CONSTRAINT "putaway_tasks_suggested_bin_id_bins_id_fk" FOREIGN KEY ("suggested_bin_id") REFERENCES "public"."bins"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "putaway_tasks" ADD CONSTRAINT "putaway_tasks_done_bin_id_bins_id_fk" FOREIGN KEY ("done_bin_id") REFERENCES "public"."bins"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "putaway_tasks" ADD CONSTRAINT "putaway_tasks_done_by_users_id_fk" FOREIGN KEY ("done_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "putaway_tasks" ADD CONSTRAINT "putaway_tasks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD CONSTRAINT "quality_checks_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD CONSTRAINT "quality_checks_goods_receipt_item_id_goods_receipt_items_id_fk" FOREIGN KEY ("goods_receipt_item_id") REFERENCES "public"."goods_receipt_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD CONSTRAINT "quality_checks_checked_by_users_id_fk" FOREIGN KEY ("checked_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD CONSTRAINT "quality_checks_released_by_users_id_fk" FOREIGN KEY ("released_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "replenishment_items" ADD CONSTRAINT "replenishment_items_request_id_replenishment_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."replenishment_requests"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "replenishment_items" ADD CONSTRAINT "replenishment_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "replenishment_requests" ADD CONSTRAINT "replenishment_requests_from_branch_id_branches_id_fk" FOREIGN KEY ("from_branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "replenishment_requests" ADD CONSTRAINT "replenishment_requests_to_branch_id_branches_id_fk" FOREIGN KEY ("to_branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "replenishment_requests" ADD CONSTRAINT "replenishment_requests_transfer_id_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transfers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "replenishment_requests" ADD CONSTRAINT "replenishment_requests_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "replenishment_requests" ADD CONSTRAINT "replenishment_requests_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "serials" ADD CONSTRAINT "serials_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "serials" ADD CONSTRAINT "serials_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "serials" ADD CONSTRAINT "serials_goods_receipt_item_id_goods_receipt_items_id_fk" FOREIGN KEY ("goods_receipt_item_id") REFERENCES "public"."goods_receipt_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "serials" ADD CONSTRAINT "serials_sale_item_fk" FOREIGN KEY ("sale_item_id","sale_sold_at") REFERENCES "public"."sale_items"("id","sold_at") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shipment_discrepancies" ADD CONSTRAINT "shipment_discrepancies_shipment_id_shipments_id_fk" FOREIGN KEY ("shipment_id") REFERENCES "public"."shipments"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shipment_discrepancies" ADD CONSTRAINT "shipment_discrepancies_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shipment_discrepancies" ADD CONSTRAINT "shipment_discrepancies_batch_id_stock_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."stock_batches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shipment_discrepancies" ADD CONSTRAINT "shipment_discrepancies_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_from_branch_id_branches_id_fk" FOREIGN KEY ("from_branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_to_branch_id_branches_id_fk" FOREIGN KEY ("to_branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_transfer_id_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transfers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_driver_id_users_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_dispatched_by_users_id_fk" FOREIGN KEY ("dispatched_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shipments" ADD CONSTRAINT "shipments_received_by_users_id_fk" FOREIGN KEY ("received_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "bin_movements_bin_variant_idx" ON "bin_movements" USING btree ("bin_id","variant_id");--> statement-breakpoint
CREATE INDEX "bin_movements_ref_idx" ON "bin_movements" USING btree ("ref_type","ref_id");--> statement-breakpoint
CREATE INDEX "bin_movements_variant_id_idx" ON "bin_movements" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "bin_movements_batch_id_idx" ON "bin_movements" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "bin_movements_created_by_idx" ON "bin_movements" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "bin_stock_uq" ON "bin_stock" USING btree ("bin_id","variant_id",coalesce("batch_id", '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
CREATE INDEX "bin_stock_variant_idx" ON "bin_stock" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "bin_stock_batch_id_idx" ON "bin_stock" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "bins_location_idx" ON "bins" USING btree ("location_id");--> statement-breakpoint
CREATE INDEX "bins_created_by_idx" ON "bins" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "bins_updated_by_idx" ON "bins" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "pick_list_items_variant_id_idx" ON "pick_list_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "pick_list_items_batch_id_idx" ON "pick_list_items" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "pick_list_items_bin_id_idx" ON "pick_list_items" USING btree ("bin_id");--> statement-breakpoint
CREATE INDEX "pick_list_items_picked_by_idx" ON "pick_list_items" USING btree ("picked_by");--> statement-breakpoint
CREATE INDEX "pick_lists_branch_status_idx" ON "pick_lists" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "pick_lists_wave_idx" ON "pick_lists" USING btree ("branch_id","wave_no");--> statement-breakpoint
CREATE INDEX "pick_lists_ref_idx" ON "pick_lists" USING btree ("ref_type","ref_id");--> statement-breakpoint
CREATE INDEX "pick_lists_assigned_to_idx" ON "pick_lists" USING btree ("assigned_to");--> statement-breakpoint
CREATE INDEX "pick_lists_created_by_idx" ON "pick_lists" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "putaway_tasks_branch_status_idx" ON "putaway_tasks" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "putaway_tasks_goods_receipt_item_id_idx" ON "putaway_tasks" USING btree ("goods_receipt_item_id");--> statement-breakpoint
CREATE INDEX "putaway_tasks_variant_id_idx" ON "putaway_tasks" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "putaway_tasks_batch_id_idx" ON "putaway_tasks" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "putaway_tasks_suggested_bin_id_idx" ON "putaway_tasks" USING btree ("suggested_bin_id");--> statement-breakpoint
CREATE INDEX "putaway_tasks_done_bin_id_idx" ON "putaway_tasks" USING btree ("done_bin_id");--> statement-breakpoint
CREATE INDEX "putaway_tasks_done_by_idx" ON "putaway_tasks" USING btree ("done_by");--> statement-breakpoint
CREATE INDEX "putaway_tasks_created_by_idx" ON "putaway_tasks" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "quality_checks_branch_result_idx" ON "quality_checks" USING btree ("branch_id","result");--> statement-breakpoint
CREATE INDEX "quality_checks_goods_receipt_item_id_idx" ON "quality_checks" USING btree ("goods_receipt_item_id");--> statement-breakpoint
CREATE INDEX "quality_checks_checked_by_idx" ON "quality_checks" USING btree ("checked_by");--> statement-breakpoint
CREATE INDEX "quality_checks_released_by_idx" ON "quality_checks" USING btree ("released_by");--> statement-breakpoint
CREATE INDEX "replenishment_items_variant_id_idx" ON "replenishment_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "replenishment_requests_to_status_idx" ON "replenishment_requests" USING btree ("to_branch_id","status");--> statement-breakpoint
CREATE INDEX "replenishment_requests_from_status_idx" ON "replenishment_requests" USING btree ("from_branch_id","status");--> statement-breakpoint
CREATE INDEX "replenishment_requests_transfer_id_idx" ON "replenishment_requests" USING btree ("transfer_id");--> statement-breakpoint
CREATE INDEX "replenishment_requests_requested_by_idx" ON "replenishment_requests" USING btree ("requested_by");--> statement-breakpoint
CREATE INDEX "replenishment_requests_approved_by_idx" ON "replenishment_requests" USING btree ("approved_by");--> statement-breakpoint
CREATE INDEX "serials_serial_no_idx" ON "serials" USING btree ("serial_no");--> statement-breakpoint
CREATE INDEX "serials_branch_status_idx" ON "serials" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "serials_goods_receipt_item_id_idx" ON "serials" USING btree ("goods_receipt_item_id");--> statement-breakpoint
CREATE INDEX "serials_sale_item_idx" ON "serials" USING btree ("sale_item_id");--> statement-breakpoint
CREATE INDEX "shipment_discrepancies_shipment_idx" ON "shipment_discrepancies" USING btree ("shipment_id");--> statement-breakpoint
CREATE INDEX "shipment_discrepancies_variant_id_idx" ON "shipment_discrepancies" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "shipment_discrepancies_batch_id_idx" ON "shipment_discrepancies" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "shipment_discrepancies_created_by_idx" ON "shipment_discrepancies" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "shipments_to_status_idx" ON "shipments" USING btree ("to_branch_id","status");--> statement-breakpoint
CREATE INDEX "shipments_from_status_idx" ON "shipments" USING btree ("from_branch_id","status");--> statement-breakpoint
CREATE INDEX "shipments_transfer_id_idx" ON "shipments" USING btree ("transfer_id");--> statement-breakpoint
CREATE INDEX "shipments_vehicle_id_idx" ON "shipments" USING btree ("vehicle_id");--> statement-breakpoint
CREATE INDEX "shipments_driver_id_idx" ON "shipments" USING btree ("driver_id");--> statement-breakpoint
CREATE INDEX "shipments_dispatched_by_idx" ON "shipments" USING btree ("dispatched_by");--> statement-breakpoint
CREATE INDEX "shipments_received_by_idx" ON "shipments" USING btree ("received_by");--> statement-breakpoint
CREATE INDEX "vehicles_branch_id_idx" ON "vehicles" USING btree ("branch_id");--> statement-breakpoint
-- WMS-02: the bin ledger is append-only; corrections are new movements.
CREATE TRIGGER bin_movements_append_only BEFORE UPDATE OR DELETE ON bin_movements
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
