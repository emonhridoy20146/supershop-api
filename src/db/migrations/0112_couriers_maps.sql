CREATE TYPE "public"."courier_booking_status" AS ENUM('requested', 'booked', 'picked_up', 'in_transit', 'delivered', 'returned', 'cancelled', 'failed');--> statement-breakpoint
CREATE TYPE "public"."courier_provider" AS ENUM('pathao', 'steadfast', 'redx', 'paperfly');--> statement-breakpoint
CREATE TYPE "public"."courier_remittance_status" AS ENUM('draft', 'posted', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."remittance_line_match" AS ENUM('matched', 'unmatched', 'amount_mismatch', 'not_delivered', 'duplicate');--> statement-breakpoint
ALTER TYPE "public"."order_fulfilment" ADD VALUE 'courier';--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'order_shipped';--> statement-breakpoint
CREATE TABLE "courier_bookings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"courier" "courier_provider" NOT NULL,
	"status" "courier_booking_status" DEFAULT 'requested' NOT NULL,
	"consignment_id" text,
	"tracking_code" text,
	"cod_paisa" bigint NOT NULL,
	"rounding_paisa" bigint DEFAULT 0 NOT NULL,
	"collected_paisa" bigint,
	"charge_paisa" bigint,
	"weight_grams" integer NOT NULL,
	"instructions" text,
	"error" text,
	"events" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"remittance_id" uuid,
	"booked_by" uuid,
	"booked_at" timestamp with time zone,
	"picked_up_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"returned_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "courier_bookings_cod_ck" CHECK ("courier_bookings"."cod_paisa" >= 0 and "courier_bookings"."rounding_paisa" >= 0),
	CONSTRAINT "courier_bookings_weight_ck" CHECK ("courier_bookings"."weight_grams" > 0)
);
--> statement-breakpoint
CREATE TABLE "courier_remittance_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"remittance_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"consignment_id" text NOT NULL,
	"cod_paisa" bigint NOT NULL,
	"fee_paisa" bigint DEFAULT 0 NOT NULL,
	"match" "remittance_line_match" NOT NULL,
	"booking_id" uuid,
	"expected_paisa" bigint,
	"branch_id" uuid,
	CONSTRAINT "courier_remittance_lines_amount_ck" CHECK ("courier_remittance_lines"."cod_paisa" >= 0 and "courier_remittance_lines"."fee_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "courier_remittances" (
	"id" uuid PRIMARY KEY NOT NULL,
	"courier" "courier_provider" NOT NULL,
	"paid_on" date NOT NULL,
	"reference" text NOT NULL,
	"cash_account_id" uuid NOT NULL,
	"status" "courier_remittance_status" DEFAULT 'draft' NOT NULL,
	"cod_paisa" bigint NOT NULL,
	"fee_paisa" bigint NOT NULL,
	"net_paisa" bigint NOT NULL,
	"matched_lines" integer DEFAULT 0 NOT NULL,
	"exception_lines" integer DEFAULT 0 NOT NULL,
	"note" text,
	"journal_entry_id" uuid,
	"created_by" uuid NOT NULL,
	"posted_by" uuid,
	"posted_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "courier_remittances_net_ck" CHECK ("courier_remittances"."net_paisa" = "courier_remittances"."cod_paisa" - "courier_remittances"."fee_paisa" and "courier_remittances"."fee_paisa" >= 0 and "courier_remittances"."cod_paisa" >= 0)
);
--> statement-breakpoint
ALTER TABLE "branches" ADD COLUMN "location" jsonb;--> statement-breakpoint
ALTER TABLE "delivery_zones" ADD COLUMN "polygon" jsonb;--> statement-breakpoint
ALTER TABLE "courier_bookings" ADD CONSTRAINT "courier_bookings_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_bookings" ADD CONSTRAINT "courier_bookings_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_bookings" ADD CONSTRAINT "courier_bookings_remittance_id_courier_remittances_id_fk" FOREIGN KEY ("remittance_id") REFERENCES "public"."courier_remittances"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_bookings" ADD CONSTRAINT "courier_bookings_booked_by_users_id_fk" FOREIGN KEY ("booked_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_remittance_lines" ADD CONSTRAINT "courier_remittance_lines_remittance_id_courier_remittances_id_fk" FOREIGN KEY ("remittance_id") REFERENCES "public"."courier_remittances"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_remittance_lines" ADD CONSTRAINT "courier_remittance_lines_booking_id_courier_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."courier_bookings"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_remittance_lines" ADD CONSTRAINT "courier_remittance_lines_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_remittances" ADD CONSTRAINT "courier_remittances_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_remittances" ADD CONSTRAINT "courier_remittances_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_remittances" ADD CONSTRAINT "courier_remittances_posted_by_users_id_fk" FOREIGN KEY ("posted_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "courier_bookings_live_uq" ON "courier_bookings" USING btree ("order_id") WHERE "courier_bookings"."status" not in ('cancelled', 'failed');--> statement-breakpoint
CREATE UNIQUE INDEX "courier_bookings_consignment_uq" ON "courier_bookings" USING btree ("courier",upper("consignment_id")) WHERE "courier_bookings"."consignment_id" is not null;--> statement-breakpoint
CREATE INDEX "courier_bookings_branch_created_idx" ON "courier_bookings" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "courier_bookings_status_idx" ON "courier_bookings" USING btree ("status","last_checked_at");--> statement-breakpoint
CREATE INDEX "courier_bookings_booked_by_idx" ON "courier_bookings" USING btree ("booked_by");--> statement-breakpoint
CREATE INDEX "courier_bookings_remittance_id_idx" ON "courier_bookings" USING btree ("remittance_id");--> statement-breakpoint
CREATE UNIQUE INDEX "courier_remittance_lines_no_uq" ON "courier_remittance_lines" USING btree ("remittance_id","line_no");--> statement-breakpoint
CREATE INDEX "courier_remittance_lines_booking_id_idx" ON "courier_remittance_lines" USING btree ("booking_id");--> statement-breakpoint
CREATE INDEX "courier_remittance_lines_branch_id_idx" ON "courier_remittance_lines" USING btree ("branch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "courier_remittances_reference_uq" ON "courier_remittances" USING btree ("courier",lower("reference"));--> statement-breakpoint
CREATE INDEX "courier_remittances_paid_on_idx" ON "courier_remittances" USING btree ("paid_on");--> statement-breakpoint
CREATE INDEX "courier_remittances_cash_account_id_idx" ON "courier_remittances" USING btree ("cash_account_id");--> statement-breakpoint
CREATE INDEX "courier_remittances_created_by_idx" ON "courier_remittances" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "courier_remittances_posted_by_idx" ON "courier_remittances" USING btree ("posted_by");