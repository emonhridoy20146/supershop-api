CREATE TYPE "public"."business_customer_status" AS ENUM('active', 'on_hold', 'closed');--> statement-breakpoint
CREATE TYPE "public"."buyer_role" AS ENUM('buyer', 'approver', 'finance');--> statement-breakpoint
CREATE TYPE "public"."challan_status" AS ENUM('issued', 'delivered', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."quote_status" AS ENUM('draft', 'pending_approval', 'sent', 'accepted', 'rejected', 'expired', 'converted', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."sales_order_source" AS ENUM('staff', 'portal', 'field', 'quote');--> statement-breakpoint
CREATE TYPE "public"."sales_order_status" AS ENUM('draft', 'confirmed', 'partially_delivered', 'delivered', 'closed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."visit_outcome" AS ENUM('order', 'collection', 'no_order', 'closed', 'not_visited');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'quote';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'sales_order';--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'challan';--> statement-breakpoint
ALTER TYPE "public"."sale_channel" ADD VALUE 'b2b';--> statement-breakpoint
ALTER TYPE "public"."doc_ref_type" ADD VALUE 'quote' BEFORE 'supplier_payment';--> statement-breakpoint
ALTER TYPE "public"."doc_ref_type" ADD VALUE 'sales_order' BEFORE 'supplier_payment';--> statement-breakpoint
ALTER TYPE "public"."doc_ref_type" ADD VALUE 'challan' BEFORE 'supplier_payment';--> statement-breakpoint
CREATE TABLE "beat_customers" (
	"beat_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "beat_customers_beat_id_customer_id_pk" PRIMARY KEY("beat_id","customer_id")
);
--> statement-breakpoint
CREATE TABLE "beat_visits" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"sales_rep_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"beat_id" uuid,
	"outcome" "visit_outcome" NOT NULL,
	"location" jsonb,
	"note" text,
	"sales_order_id" uuid,
	"payment_id" uuid,
	"business_date" date NOT NULL,
	"visited_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "beats" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"sales_rep_id" uuid NOT NULL,
	"weekdays" jsonb NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "business_addresses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"label" text NOT NULL,
	"address" jsonb NOT NULL,
	"contact_name" text,
	"contact_phone" text,
	"is_default" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "business_buyers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL,
	"email" text,
	"role" "buyer_role" DEFAULT 'buyer' NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "business_buyers_phone_ck" CHECK ("business_buyers"."phone" ~ '^01[3-9][0-9]{8}$')
);
--> statement-breakpoint
CREATE TABLE "business_customers" (
	"customer_id" uuid PRIMARY KEY NOT NULL,
	"legal_name" text NOT NULL,
	"bin" text,
	"tin" text,
	"trade_licence_no" text,
	"trade_licence_expires_on" date,
	"branch_id" uuid NOT NULL,
	"sales_rep_id" uuid,
	"price_list_id" uuid,
	"payment_terms_days" integer DEFAULT 0 NOT NULL,
	"min_order_paisa" bigint DEFAULT 0 NOT NULL,
	"delivery_charge_paisa" bigint DEFAULT 0 NOT NULL,
	"free_delivery_from_paisa" bigint,
	"delivery_weekdays" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" "business_customer_status" DEFAULT 'active' NOT NULL,
	"notes" text,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "business_customers_terms_ck" CHECK ("business_customers"."payment_terms_days" between 0 and 365 and "business_customers"."min_order_paisa" >= 0 and "business_customers"."delivery_charge_paisa" >= 0 and ("business_customers"."free_delivery_from_paisa" is null or "business_customers"."free_delivery_from_paisa" >= 0)),
	CONSTRAINT "business_customers_bin_ck" CHECK ("business_customers"."bin" is null or "business_customers"."bin" ~ '^[0-9]{9}([0-9]{4})?$')
);
--> statement-breakpoint
CREATE TABLE "challan_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"challan_id" uuid NOT NULL,
	"sales_order_item_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"unit_price_paisa" bigint NOT NULL,
	"line_total_paisa" bigint NOT NULL,
	CONSTRAINT "challan_items_ck" CHECK ("challan_items"."qty_milli" > 0 and "challan_items"."line_total_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "challans" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"sales_order_id" uuid NOT NULL,
	"status" "challan_status" DEFAULT 'issued' NOT NULL,
	"address_id" uuid,
	"sale_id" uuid NOT NULL,
	"sale_sold_at" timestamp with time zone NOT NULL,
	"delivery_charge_paisa" bigint DEFAULT 0 NOT NULL,
	"vehicle_no" text,
	"driver_name" text,
	"driver_phone" text,
	"notes" text,
	"issued_by" uuid,
	"issued_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone,
	"received_by" text,
	"delivered_location" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "challans_delivered_ck" CHECK (("challans"."status" = 'delivered') = ("challans"."delivered_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "price_list_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"price_list_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"min_qty_milli" bigint DEFAULT 0 NOT NULL,
	"price_paisa" bigint NOT NULL,
	CONSTRAINT "price_list_items_ck" CHECK ("price_list_items"."min_qty_milli" >= 0 and "price_list_items"."price_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "price_lists" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"valid_from" date,
	"valid_to" date,
	"is_active" boolean DEFAULT true NOT NULL,
	"notes" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "price_lists_dates_ck" CHECK ("price_lists"."valid_from" is null or "price_lists"."valid_to" is null or "price_lists"."valid_to" >= "price_lists"."valid_from")
);
--> statement-breakpoint
CREATE TABLE "quote_items" (
	"quote_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"line_no" integer NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"list_unit_price_paisa" bigint NOT NULL,
	"unit_price_paisa" bigint NOT NULL,
	"line_total_paisa" bigint NOT NULL,
	"vat_rate_bp" integer NOT NULL,
	"note" text,
	CONSTRAINT "quote_items_ck" CHECK ("quote_items"."qty_milli" > 0 and "quote_items"."unit_price_paisa" >= 0 and "quote_items"."list_unit_price_paisa" >= 0 and "quote_items"."line_total_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "quotes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"address_id" uuid,
	"status" "quote_status" DEFAULT 'draft' NOT NULL,
	"valid_until" date NOT NULL,
	"notes" text,
	"subtotal_paisa" bigint NOT NULL,
	"below_list_paisa" bigint DEFAULT 0 NOT NULL,
	"total_paisa" bigint NOT NULL,
	"needs_approval" boolean DEFAULT false NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"rejected_reason" text,
	"sales_order_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quotes_amounts_ck" CHECK ("quotes"."subtotal_paisa" >= 0 and "quotes"."total_paisa" >= 0 and "quotes"."below_list_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "sales_order_items" (
	"sales_order_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY NOT NULL,
	"line_no" integer NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"list_unit_price_paisa" bigint NOT NULL,
	"unit_price_paisa" bigint NOT NULL,
	"line_total_paisa" bigint NOT NULL,
	"vat_rate_bp" integer NOT NULL,
	"note" text,
	"delivered_milli" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "sales_order_items_ck" CHECK ("sales_order_items"."qty_milli" > 0 and "sales_order_items"."delivered_milli" >= 0 and "sales_order_items"."delivered_milli" <= "sales_order_items"."qty_milli" and "sales_order_items"."unit_price_paisa" >= 0 and "sales_order_items"."line_total_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "sales_orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"address_id" uuid,
	"status" "sales_order_status" DEFAULT 'draft' NOT NULL,
	"source" "sales_order_source" DEFAULT 'staff' NOT NULL,
	"quote_id" uuid,
	"requested_date" date,
	"customer_ref" text,
	"notes" text,
	"subtotal_paisa" bigint NOT NULL,
	"total_paisa" bigint NOT NULL,
	"sales_rep_id" uuid,
	"created_by" uuid,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sales_orders_amounts_ck" CHECK ("sales_orders"."subtotal_paisa" >= 0 and "sales_orders"."total_paisa" >= 0),
	CONSTRAINT "sales_orders_cancel_ck" CHECK (("sales_orders"."status" = 'cancelled') = ("sales_orders"."cancelled_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "beat_customers" ADD CONSTRAINT "beat_customers_beat_id_beats_id_fk" FOREIGN KEY ("beat_id") REFERENCES "public"."beats"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "beat_customers" ADD CONSTRAINT "beat_customers_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "beat_visits" ADD CONSTRAINT "beat_visits_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "beat_visits" ADD CONSTRAINT "beat_visits_sales_rep_id_users_id_fk" FOREIGN KEY ("sales_rep_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "beat_visits" ADD CONSTRAINT "beat_visits_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "beat_visits" ADD CONSTRAINT "beat_visits_beat_id_beats_id_fk" FOREIGN KEY ("beat_id") REFERENCES "public"."beats"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "beat_visits" ADD CONSTRAINT "beat_visits_sales_order_id_sales_orders_id_fk" FOREIGN KEY ("sales_order_id") REFERENCES "public"."sales_orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "beat_visits" ADD CONSTRAINT "beat_visits_payment_id_customer_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."customer_payments"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "beats" ADD CONSTRAINT "beats_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "beats" ADD CONSTRAINT "beats_sales_rep_id_users_id_fk" FOREIGN KEY ("sales_rep_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "beats" ADD CONSTRAINT "beats_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "business_addresses" ADD CONSTRAINT "business_addresses_customer_id_business_customers_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."business_customers"("customer_id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "business_buyers" ADD CONSTRAINT "business_buyers_customer_id_business_customers_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."business_customers"("customer_id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "business_buyers" ADD CONSTRAINT "business_buyers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "business_buyers" ADD CONSTRAINT "business_buyers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "business_customers" ADD CONSTRAINT "business_customers_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "business_customers" ADD CONSTRAINT "business_customers_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "business_customers" ADD CONSTRAINT "business_customers_sales_rep_id_users_id_fk" FOREIGN KEY ("sales_rep_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "business_customers" ADD CONSTRAINT "business_customers_price_list_id_price_lists_id_fk" FOREIGN KEY ("price_list_id") REFERENCES "public"."price_lists"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "business_customers" ADD CONSTRAINT "business_customers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "business_customers" ADD CONSTRAINT "business_customers_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "challan_items" ADD CONSTRAINT "challan_items_challan_id_challans_id_fk" FOREIGN KEY ("challan_id") REFERENCES "public"."challans"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "challan_items" ADD CONSTRAINT "challan_items_sales_order_item_id_sales_order_items_id_fk" FOREIGN KEY ("sales_order_item_id") REFERENCES "public"."sales_order_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "challan_items" ADD CONSTRAINT "challan_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "challans" ADD CONSTRAINT "challans_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "challans" ADD CONSTRAINT "challans_customer_id_business_customers_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."business_customers"("customer_id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "challans" ADD CONSTRAINT "challans_sales_order_id_sales_orders_id_fk" FOREIGN KEY ("sales_order_id") REFERENCES "public"."sales_orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "challans" ADD CONSTRAINT "challans_address_id_business_addresses_id_fk" FOREIGN KEY ("address_id") REFERENCES "public"."business_addresses"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "challans" ADD CONSTRAINT "challans_issued_by_users_id_fk" FOREIGN KEY ("issued_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "challans" ADD CONSTRAINT "challans_sale_fk" FOREIGN KEY ("sale_id","sale_sold_at") REFERENCES "public"."sales"("id","sold_at") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "price_list_items" ADD CONSTRAINT "price_list_items_price_list_id_price_lists_id_fk" FOREIGN KEY ("price_list_id") REFERENCES "public"."price_lists"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "price_list_items" ADD CONSTRAINT "price_list_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "price_lists" ADD CONSTRAINT "price_lists_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quote_items" ADD CONSTRAINT "quote_items_quote_id_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."quotes"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quote_items" ADD CONSTRAINT "quote_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_customer_id_business_customers_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."business_customers"("customer_id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_address_id_business_addresses_id_fk" FOREIGN KEY ("address_id") REFERENCES "public"."business_addresses"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_sales_order_id_sales_orders_id_fk" FOREIGN KEY ("sales_order_id") REFERENCES "public"."sales_orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sales_order_items" ADD CONSTRAINT "sales_order_items_sales_order_id_sales_orders_id_fk" FOREIGN KEY ("sales_order_id") REFERENCES "public"."sales_orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sales_order_items" ADD CONSTRAINT "sales_order_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sales_orders" ADD CONSTRAINT "sales_orders_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sales_orders" ADD CONSTRAINT "sales_orders_customer_id_business_customers_customer_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."business_customers"("customer_id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sales_orders" ADD CONSTRAINT "sales_orders_address_id_business_addresses_id_fk" FOREIGN KEY ("address_id") REFERENCES "public"."business_addresses"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sales_orders" ADD CONSTRAINT "sales_orders_quote_id_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."quotes"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sales_orders" ADD CONSTRAINT "sales_orders_sales_rep_id_users_id_fk" FOREIGN KEY ("sales_rep_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sales_orders" ADD CONSTRAINT "sales_orders_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sales_orders" ADD CONSTRAINT "sales_orders_confirmed_by_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "beat_customers_customer_id_idx" ON "beat_customers" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "beat_visits_rep_idx" ON "beat_visits" USING btree ("sales_rep_id","business_date");--> statement-breakpoint
CREATE INDEX "beat_visits_customer_idx" ON "beat_visits" USING btree ("customer_id","visited_at");--> statement-breakpoint
CREATE INDEX "beat_visits_branch_idx" ON "beat_visits" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "beat_visits_beat_id_idx" ON "beat_visits" USING btree ("beat_id");--> statement-breakpoint
CREATE INDEX "beat_visits_sales_order_id_idx" ON "beat_visits" USING btree ("sales_order_id");--> statement-breakpoint
CREATE INDEX "beat_visits_payment_id_idx" ON "beat_visits" USING btree ("payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "beats_name_uq" ON "beats" USING btree ("branch_id",lower("name"));--> statement-breakpoint
CREATE INDEX "beats_sales_rep_idx" ON "beats" USING btree ("sales_rep_id");--> statement-breakpoint
CREATE INDEX "beats_created_by_idx" ON "beats" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "business_addresses_customer_idx" ON "business_addresses" USING btree ("customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "business_addresses_default_uq" ON "business_addresses" USING btree ("customer_id") WHERE "business_addresses"."is_default" and "business_addresses"."is_active";--> statement-breakpoint
CREATE UNIQUE INDEX "business_buyers_user_uq" ON "business_buyers" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "business_buyers_phone_uq" ON "business_buyers" USING btree ("phone") WHERE "business_buyers"."is_active";--> statement-breakpoint
CREATE INDEX "business_buyers_customer_idx" ON "business_buyers" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "business_buyers_created_by_idx" ON "business_buyers" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "business_customers_branch_idx" ON "business_customers" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "business_customers_sales_rep_idx" ON "business_customers" USING btree ("sales_rep_id");--> statement-breakpoint
CREATE INDEX "business_customers_price_list_id_idx" ON "business_customers" USING btree ("price_list_id");--> statement-breakpoint
CREATE INDEX "business_customers_created_by_idx" ON "business_customers" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "business_customers_updated_by_idx" ON "business_customers" USING btree ("updated_by");--> statement-breakpoint
CREATE UNIQUE INDEX "challan_items_line_uq" ON "challan_items" USING btree ("challan_id","sales_order_item_id");--> statement-breakpoint
CREATE INDEX "challan_items_sales_order_item_id_idx" ON "challan_items" USING btree ("sales_order_item_id");--> statement-breakpoint
CREATE INDEX "challan_items_variant_id_idx" ON "challan_items" USING btree ("variant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "challans_number_uq" ON "challans" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "challans_sale_uq" ON "challans" USING btree ("sale_id");--> statement-breakpoint
CREATE INDEX "challans_branch_idx" ON "challans" USING btree ("branch_id","issued_at");--> statement-breakpoint
CREATE INDEX "challans_customer_idx" ON "challans" USING btree ("customer_id","issued_at");--> statement-breakpoint
CREATE INDEX "challans_sales_order_idx" ON "challans" USING btree ("sales_order_id");--> statement-breakpoint
CREATE INDEX "challans_address_id_idx" ON "challans" USING btree ("address_id");--> statement-breakpoint
CREATE INDEX "challans_issued_by_idx" ON "challans" USING btree ("issued_by");--> statement-breakpoint
CREATE UNIQUE INDEX "price_list_items_break_uq" ON "price_list_items" USING btree ("price_list_id","variant_id","min_qty_milli");--> statement-breakpoint
CREATE INDEX "price_list_items_variant_id_idx" ON "price_list_items" USING btree ("variant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "price_lists_name_uq" ON "price_lists" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "price_lists_created_by_idx" ON "price_lists" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "quote_items_line_uq" ON "quote_items" USING btree ("quote_id","line_no");--> statement-breakpoint
CREATE INDEX "quote_items_variant_id_idx" ON "quote_items" USING btree ("variant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "quotes_number_uq" ON "quotes" USING btree ("number");--> statement-breakpoint
CREATE INDEX "quotes_branch_idx" ON "quotes" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "quotes_customer_idx" ON "quotes" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "quotes_status_idx" ON "quotes" USING btree ("status","valid_until");--> statement-breakpoint
CREATE INDEX "quotes_address_id_idx" ON "quotes" USING btree ("address_id");--> statement-breakpoint
CREATE INDEX "quotes_approved_by_idx" ON "quotes" USING btree ("approved_by");--> statement-breakpoint
CREATE INDEX "quotes_sales_order_id_idx" ON "quotes" USING btree ("sales_order_id");--> statement-breakpoint
CREATE INDEX "quotes_created_by_idx" ON "quotes" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "sales_order_items_line_uq" ON "sales_order_items" USING btree ("sales_order_id","line_no");--> statement-breakpoint
CREATE UNIQUE INDEX "sales_order_items_variant_uq" ON "sales_order_items" USING btree ("sales_order_id","variant_id");--> statement-breakpoint
CREATE INDEX "sales_order_items_variant_id_idx" ON "sales_order_items" USING btree ("variant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sales_orders_number_uq" ON "sales_orders" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "sales_orders_quote_uq" ON "sales_orders" USING btree ("quote_id") WHERE "sales_orders"."quote_id" is not null;--> statement-breakpoint
CREATE INDEX "sales_orders_branch_idx" ON "sales_orders" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "sales_orders_customer_idx" ON "sales_orders" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "sales_orders_status_idx" ON "sales_orders" USING btree ("status");--> statement-breakpoint
CREATE INDEX "sales_orders_address_id_idx" ON "sales_orders" USING btree ("address_id");--> statement-breakpoint
CREATE INDEX "sales_orders_sales_rep_id_idx" ON "sales_orders" USING btree ("sales_rep_id");--> statement-breakpoint
CREATE INDEX "sales_orders_created_by_idx" ON "sales_orders" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "sales_orders_confirmed_by_idx" ON "sales_orders" USING btree ("confirmed_by");