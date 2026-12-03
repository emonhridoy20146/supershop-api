CREATE TYPE "public"."dock_appointment_status" AS ENUM('booked', 'arrived', 'completed', 'no_show', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."product_proposal_status" AS ENUM('submitted', 'approved', 'rejected', 'withdrawn');--> statement-breakpoint
CREATE TABLE "dock_appointments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"supplier_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"date" date NOT NULL,
	"start_time" text NOT NULL,
	"end_time" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"status" "dock_appointment_status" DEFAULT 'booked' NOT NULL,
	"asn_id" uuid,
	"purchase_order_id" uuid,
	"vehicle_no" text,
	"driver_name" text,
	"driver_phone" text,
	"note" text,
	"cancel_reason" text,
	"status_changed_at" timestamp with time zone,
	"status_changed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dock_appointments_number_uq" UNIQUE("number"),
	CONSTRAINT "dock_appointments_time_ck" CHECK ("dock_appointments"."start_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' and "dock_appointments"."end_time" > "dock_appointments"."start_time")
);
--> statement-breakpoint
CREATE TABLE "product_proposals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"supplier_id" uuid NOT NULL,
	"name" text NOT NULL,
	"brand" text,
	"barcode" text,
	"supplier_sku" text,
	"pack_description" text NOT NULL,
	"shelf_life_days" integer,
	"proposed_cost_paisa" bigint NOT NULL,
	"proposed_mrp_paisa" bigint,
	"category_hint" text,
	"description" text,
	"image_file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" "product_proposal_status" DEFAULT 'submitted' NOT NULL,
	"variant_id" uuid,
	"decision_note" text,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_proposals_number_uq" UNIQUE("number"),
	CONSTRAINT "product_proposals_ck" CHECK ("product_proposals"."proposed_cost_paisa" > 0 and ("product_proposals"."status" = 'approved') = ("product_proposals"."variant_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "supplier_price_lists" ADD COLUMN "proposed_by_supplier" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "dock_appointments" ADD CONSTRAINT "dock_appointments_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dock_appointments" ADD CONSTRAINT "dock_appointments_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dock_appointments" ADD CONSTRAINT "dock_appointments_asn_id_asns_id_fk" FOREIGN KEY ("asn_id") REFERENCES "public"."asns"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dock_appointments" ADD CONSTRAINT "dock_appointments_purchase_order_id_purchase_orders_id_fk" FOREIGN KEY ("purchase_order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dock_appointments" ADD CONSTRAINT "dock_appointments_status_changed_by_users_id_fk" FOREIGN KEY ("status_changed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dock_appointments" ADD CONSTRAINT "dock_appointments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "product_proposals" ADD CONSTRAINT "product_proposals_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "product_proposals" ADD CONSTRAINT "product_proposals_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "product_proposals" ADD CONSTRAINT "product_proposals_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "product_proposals" ADD CONSTRAINT "product_proposals_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "dock_appointments_branch_date_idx" ON "dock_appointments" USING btree ("branch_id","date");--> statement-breakpoint
CREATE INDEX "dock_appointments_supplier_idx" ON "dock_appointments" USING btree ("supplier_id","starts_at");--> statement-breakpoint
CREATE INDEX "dock_appointments_asn_id_idx" ON "dock_appointments" USING btree ("asn_id");--> statement-breakpoint
CREATE INDEX "dock_appointments_purchase_order_id_idx" ON "dock_appointments" USING btree ("purchase_order_id");--> statement-breakpoint
CREATE INDEX "dock_appointments_status_changed_by_idx" ON "dock_appointments" USING btree ("status_changed_by");--> statement-breakpoint
CREATE INDEX "dock_appointments_created_by_idx" ON "dock_appointments" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "product_proposals_supplier_idx" ON "product_proposals" USING btree ("supplier_id","status");--> statement-breakpoint
CREATE INDEX "product_proposals_variant_id_idx" ON "product_proposals" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "product_proposals_decided_by_idx" ON "product_proposals" USING btree ("decided_by");--> statement-breakpoint
CREATE INDEX "product_proposals_created_by_idx" ON "product_proposals" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "product_proposals_open_barcode_uq" ON "product_proposals" USING btree ("supplier_id","barcode") WHERE "product_proposals"."status" = 'submitted' and "product_proposals"."barcode" is not null;--> statement-breakpoint
-- D-152: running numbers for delivery appointments (DA-) and product proposals (PP-).
CREATE SEQUENCE IF NOT EXISTS dock_appointment_number_seq;--> statement-breakpoint
CREATE SEQUENCE IF NOT EXISTS product_proposal_number_seq;--> statement-breakpoint
-- What the supplier portal reads under RLS: its appointments, proposals and price lists.
GRANT SELECT ON dock_appointments, product_proposals, supplier_price_lists, supplier_price_list_items TO supershop_supplier_portal;--> statement-breakpoint
ALTER TABLE dock_appointments ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY dock_appointments_portal ON dock_appointments FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE product_proposals ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY product_proposals_portal ON product_proposals FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE supplier_price_lists ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_price_lists_portal ON supplier_price_lists FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id() AND status <> 'draft');--> statement-breakpoint
ALTER TABLE supplier_price_list_items ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY supplier_price_list_items_portal ON supplier_price_list_items FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM supplier_price_lists l WHERE l.id = price_list_id));
