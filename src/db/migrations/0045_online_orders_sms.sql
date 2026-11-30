CREATE TYPE "public"."banner_placement" AS ENUM('store_home', 'customer_display');--> statement-breakpoint
CREATE TYPE "public"."order_fulfilment" AS ENUM('delivery', 'pickup');--> statement-breakpoint
CREATE TYPE "public"."order_item_status" AS ENUM('pending', 'picked', 'short', 'substituted', 'removed');--> statement-breakpoint
CREATE TYPE "public"."order_payment_method" AS ENUM('cod', 'credit');--> statement-breakpoint
CREATE TYPE "public"."order_source" AS ENUM('web', 'app', 'phone', 'whatsapp', 'facebook');--> statement-breakpoint
CREATE TYPE "public"."order_status" AS ENUM('placed', 'confirmed', 'picking', 'packed', 'out_for_delivery', 'delivered', 'cancelled', 'returned');--> statement-breakpoint
CREATE TYPE "public"."sms_purpose" AS ENUM('otp', 'transactional', 'marketing');--> statement-breakpoint
CREATE TYPE "public"."sms_status" AS ENUM('queued', 'sent', 'delivered', 'failed', 'skipped');--> statement-breakpoint
CREATE TABLE "banners" (
	"id" uuid PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"image_file_id" uuid NOT NULL,
	"link" text,
	"placement" "banner_placement" NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "banners_window_ck" CHECK ("banners"."ends_at" > "banners"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "cart_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cart_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cart_items_variant_uq" UNIQUE("cart_id","variant_id"),
	CONSTRAINT "cart_items_qty_ck" CHECK ("cart_items"."qty_milli" > 0)
);
--> statement-breakpoint
CREATE TABLE "carts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid,
	"token_hash" text,
	"branch_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "carts_owner_ck" CHECK (("carts"."customer_id" is null) <> ("carts"."token_hash" is null))
);
--> statement-breakpoint
CREATE TABLE "delivery_slots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"weekday" smallint NOT NULL,
	"start_time" time NOT NULL,
	"end_time" time NOT NULL,
	"capacity" integer NOT NULL,
	"cutoff_minutes" integer DEFAULT 60 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "delivery_slots_window_uq" UNIQUE("branch_id","weekday","start_time"),
	CONSTRAINT "delivery_slots_ck" CHECK ("delivery_slots"."weekday" between 0 and 6 and "delivery_slots"."end_time" > "delivery_slots"."start_time" and "delivery_slots"."capacity" > 0 and "delivery_slots"."cutoff_minutes" between 0 and 10080)
);
--> statement-breakpoint
CREATE TABLE "delivery_zones" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"name" text NOT NULL,
	"areas" text[] DEFAULT '{}'::text[] NOT NULL,
	"postcodes" text[] DEFAULT '{}'::text[] NOT NULL,
	"fee_paisa" bigint NOT NULL,
	"min_order_paisa" bigint DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "delivery_zones_amounts_ck" CHECK ("delivery_zones"."fee_paisa" >= 0 and "delivery_zones"."min_order_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "order_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"status" "order_status" NOT NULL,
	"note" text,
	"actor_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"picked_milli" bigint,
	"unit_price_paisa" bigint NOT NULL,
	"line_total_paisa" bigint NOT NULL,
	"substitute_variant_id" uuid,
	"status" "order_item_status" DEFAULT 'pending' NOT NULL,
	"note" text,
	CONSTRAINT "order_items_line_uq" UNIQUE("order_id","line_no"),
	CONSTRAINT "order_items_ck" CHECK ("order_items"."qty_milli" > 0 and "order_items"."picked_milli" >= 0 and "order_items"."unit_price_paisa" >= 0 and "order_items"."line_total_paisa" >= 0),
	CONSTRAINT "order_items_substitute_ck" CHECK (("order_items"."status" = 'substituted') = ("order_items"."substitute_variant_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"contact_name" text NOT NULL,
	"contact_phone" text NOT NULL,
	"fulfilment" "order_fulfilment" NOT NULL,
	"address" jsonb,
	"zone_id" uuid,
	"slot_id" uuid,
	"slot_date" date,
	"status" "order_status" DEFAULT 'placed' NOT NULL,
	"source" "order_source" NOT NULL,
	"payment_method" "order_payment_method" NOT NULL,
	"subtotal_paisa" bigint NOT NULL,
	"discount_paisa" bigint DEFAULT 0 NOT NULL,
	"delivery_fee_paisa" bigint DEFAULT 0 NOT NULL,
	"points_redeemed" integer DEFAULT 0 NOT NULL,
	"points_value_paisa" bigint DEFAULT 0 NOT NULL,
	"total_paisa" bigint NOT NULL,
	"coupon_code" text,
	"note" text,
	"sale_id" uuid,
	"sale_sold_at" timestamp with time zone,
	"assigned_to" uuid,
	"cod_collected_paisa" bigint,
	"cod_settled_shift_id" uuid,
	"cod_settled_at" timestamp with time zone,
	"cancel_reason" text,
	"placed_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"packed_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"entered_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_number_uq" UNIQUE("number"),
	CONSTRAINT "orders_amounts_ck" CHECK ("orders"."subtotal_paisa" >= 0 and "orders"."discount_paisa" >= 0 and "orders"."delivery_fee_paisa" >= 0 and "orders"."points_redeemed" >= 0 and "orders"."points_value_paisa" >= 0 and "orders"."total_paisa" >= 0 and "orders"."total_paisa" = "orders"."subtotal_paisa" - "orders"."discount_paisa" + "orders"."delivery_fee_paisa" - "orders"."points_value_paisa"),
	CONSTRAINT "orders_delivery_ck" CHECK (("orders"."fulfilment" = 'delivery') = ("orders"."address" is not null and "orders"."zone_id" is not null)),
	CONSTRAINT "orders_slot_ck" CHECK (("orders"."slot_id" is null) = ("orders"."slot_date" is null)),
	CONSTRAINT "orders_sale_ck" CHECK (("orders"."sale_id" is null) = ("orders"."sale_sold_at" is null)),
	CONSTRAINT "orders_cod_ck" CHECK ("orders"."cod_collected_paisa" >= 0),
	CONSTRAINT "orders_cancel_ck" CHECK (("orders"."status" = 'cancelled') = ("orders"."cancelled_at" is not null and "orders"."cancel_reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "sms_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"to_phone" text NOT NULL,
	"template" text NOT NULL,
	"purpose" "sms_purpose" NOT NULL,
	"body" text NOT NULL,
	"status" "sms_status" DEFAULT 'queued' NOT NULL,
	"provider" text NOT NULL,
	"provider_ref" text,
	"segments" integer DEFAULT 1 NOT NULL,
	"cost_paisa" bigint DEFAULT 0 NOT NULL,
	"error" text,
	"branch_id" uuid,
	"related_type" text,
	"related_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "sms_messages_cost_ck" CHECK ("sms_messages"."cost_paisa" >= 0 and "sms_messages"."segments" > 0),
	CONSTRAINT "sms_messages_related_ck" CHECK (("sms_messages"."related_type" is null) = ("sms_messages"."related_id" is null))
);
--> statement-breakpoint
ALTER TABLE "banners" ADD CONSTRAINT "banners_image_file_id_files_id_fk" FOREIGN KEY ("image_file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "banners" ADD CONSTRAINT "banners_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "banners" ADD CONSTRAINT "banners_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_cart_id_carts_id_fk" FOREIGN KEY ("cart_id") REFERENCES "public"."carts"("id") ON DELETE cascade ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "carts_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "carts_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "delivery_slots" ADD CONSTRAINT "delivery_slots_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "delivery_slots" ADD CONSTRAINT "delivery_slots_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "delivery_slots" ADD CONSTRAINT "delivery_slots_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "delivery_zones" ADD CONSTRAINT "delivery_zones_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "delivery_zones" ADD CONSTRAINT "delivery_zones_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "delivery_zones" ADD CONSTRAINT "delivery_zones_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_events" ADD CONSTRAINT "order_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_substitute_variant_id_variants_id_fk" FOREIGN KEY ("substitute_variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_zone_id_delivery_zones_id_fk" FOREIGN KEY ("zone_id") REFERENCES "public"."delivery_zones"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_slot_id_delivery_slots_id_fk" FOREIGN KEY ("slot_id") REFERENCES "public"."delivery_slots"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_assigned_to_users_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_cod_settled_shift_id_shifts_id_fk" FOREIGN KEY ("cod_settled_shift_id") REFERENCES "public"."shifts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_entered_by_users_id_fk" FOREIGN KEY ("entered_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_sale_fk" FOREIGN KEY ("sale_id","sale_sold_at") REFERENCES "public"."sales"("id","sold_at") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "sms_messages" ADD CONSTRAINT "sms_messages_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "banners_placement_idx" ON "banners" USING btree ("placement","sort_order");--> statement-breakpoint
CREATE INDEX "banners_image_file_id_idx" ON "banners" USING btree ("image_file_id");--> statement-breakpoint
CREATE INDEX "banners_created_by_idx" ON "banners" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "banners_updated_by_idx" ON "banners" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "cart_items_variant_id_idx" ON "cart_items" USING btree ("variant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "carts_customer_uq" ON "carts" USING btree ("customer_id") WHERE "carts"."customer_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "carts_token_uq" ON "carts" USING btree ("token_hash") WHERE "carts"."token_hash" is not null;--> statement-breakpoint
CREATE INDEX "carts_branch_idx" ON "carts" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "carts_expires_idx" ON "carts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "delivery_slots_created_by_idx" ON "delivery_slots" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "delivery_slots_updated_by_idx" ON "delivery_slots" USING btree ("updated_by");--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_zones_branch_name_uq" ON "delivery_zones" USING btree ("branch_id",lower("name"));--> statement-breakpoint
CREATE INDEX "delivery_zones_created_by_idx" ON "delivery_zones" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "delivery_zones_updated_by_idx" ON "delivery_zones" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "order_events_order_idx" ON "order_events" USING btree ("order_id","at");--> statement-breakpoint
CREATE INDEX "order_events_actor_id_idx" ON "order_events" USING btree ("actor_id");--> statement-breakpoint
CREATE INDEX "order_items_variant_id_idx" ON "order_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "order_items_substitute_variant_id_idx" ON "order_items" USING btree ("substitute_variant_id");--> statement-breakpoint
CREATE INDEX "orders_branch_status_idx" ON "orders" USING btree ("branch_id","status","placed_at");--> statement-breakpoint
CREATE INDEX "orders_customer_idx" ON "orders" USING btree ("customer_id","placed_at");--> statement-breakpoint
CREATE INDEX "orders_zone_id_idx" ON "orders" USING btree ("zone_id");--> statement-breakpoint
CREATE INDEX "orders_slot_idx" ON "orders" USING btree ("slot_id","slot_date");--> statement-breakpoint
CREATE INDEX "orders_assigned_to_idx" ON "orders" USING btree ("assigned_to");--> statement-breakpoint
CREATE INDEX "orders_cod_settled_shift_id_idx" ON "orders" USING btree ("cod_settled_shift_id");--> statement-breakpoint
CREATE INDEX "orders_entered_by_idx" ON "orders" USING btree ("entered_by");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_sale_uq" ON "orders" USING btree ("sale_id") WHERE "orders"."sale_id" is not null;--> statement-breakpoint
CREATE INDEX "sms_messages_created_idx" ON "sms_messages" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "sms_messages_phone_idx" ON "sms_messages" USING btree ("to_phone","created_at");--> statement-breakpoint
CREATE INDEX "sms_messages_related_idx" ON "sms_messages" USING btree ("related_type","related_id");--> statement-breakpoint
CREATE INDEX "sms_messages_branch_id_idx" ON "sms_messages" USING btree ("branch_id");--> statement-breakpoint
-- ONL-05: order events are append-only.
CREATE TRIGGER order_events_append_only BEFORE UPDATE OR DELETE ON order_events
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
-- VAT-08: orders and their lines are documents; they are cancelled, never deleted.
CREATE TRIGGER orders_no_delete BEFORE DELETE ON orders
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();--> statement-breakpoint
CREATE TRIGGER order_items_no_delete BEFORE DELETE ON order_items
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();--> statement-breakpoint
-- Columns named here never change once the row is written (the opposite of
-- reject_immutable_update, whose arguments are the columns that may change).
CREATE OR REPLACE FUNCTION reject_column_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  i integer;
BEGIN
  FOR i IN 0 .. TG_NARGS - 1 LOOP
    IF (to_jsonb(OLD) -> TG_ARGV[i]) IS DISTINCT FROM (to_jsonb(NEW) -> TG_ARGV[i]) THEN
      RAISE EXCEPTION 'cannot change % of % %: it is fixed when the record is made',
        TG_ARGV[i], TG_TABLE_NAME, to_jsonb(OLD) ->> 'id'
        USING ERRCODE = 'SS003';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;--> statement-breakpoint
-- An order's number, branch, customer, source, placing time and keying staff never change.
CREATE TRIGGER orders_fixed_columns BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION reject_column_change('number', 'branch_id', 'customer_id', 'source', 'placed_at', 'entered_by');--> statement-breakpoint
-- A line's product and price at placing never change (what is picked is recorded beside them).
CREATE TRIGGER order_items_fixed_columns BEFORE UPDATE ON order_items
  FOR EACH ROW EXECUTE FUNCTION reject_column_change('order_id', 'line_no', 'variant_id', 'unit_price_paisa');--> statement-breakpoint
-- NTF-04: the SMS log keeps every message; only its delivery status moves.
CREATE TRIGGER sms_messages_no_delete BEFORE DELETE ON sms_messages
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete();
