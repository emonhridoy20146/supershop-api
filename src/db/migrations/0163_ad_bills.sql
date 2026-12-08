CREATE TYPE "public"."ad_bill_status" AS ENUM('posted', 'cancelled');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'ad_invoice';--> statement-breakpoint
CREATE TABLE "ad_booking_bills" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"booking_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"business_date" date NOT NULL,
	"through_date" date NOT NULL,
	"units_from" integer NOT NULL,
	"units_to" integer NOT NULL,
	"net_paisa" bigint NOT NULL,
	"vat_rate_bp" integer NOT NULL,
	"vat_paisa" bigint NOT NULL,
	"total_paisa" bigint NOT NULL,
	"status" "ad_bill_status" DEFAULT 'posted' NOT NULL,
	"note" text,
	"journal_entry_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancel_business_date" date,
	"cancel_reason" text,
	CONSTRAINT "ad_booking_bills_amounts_ck" CHECK ("ad_booking_bills"."net_paisa" > 0 and "ad_booking_bills"."vat_paisa" >= 0
        and "ad_booking_bills"."total_paisa" = "ad_booking_bills"."net_paisa" + "ad_booking_bills"."vat_paisa"),
	CONSTRAINT "ad_booking_bills_units_ck" CHECK ("ad_booking_bills"."units_from" >= 0 and "ad_booking_bills"."units_to" >= "ad_booking_bills"."units_from"),
	CONSTRAINT "ad_booking_bills_status_ck" CHECK (("ad_booking_bills"."status"::text = 'posted' and "ad_booking_bills"."cancelled_at" is null)
        or ("ad_booking_bills"."status"::text = 'cancelled' and "ad_booking_bills"."cancelled_at" is not null
          and "ad_booking_bills"."cancelled_by" is not null and "ad_booking_bills"."cancel_business_date" is not null
          and "ad_booking_bills"."cancel_reason" is not null))
);
--> statement-breakpoint
ALTER TABLE "ad_booking_bills" ADD CONSTRAINT "ad_booking_bills_booking_id_ad_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."ad_bookings"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_booking_bills" ADD CONSTRAINT "ad_booking_bills_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_booking_bills" ADD CONSTRAINT "ad_booking_bills_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_booking_bills" ADD CONSTRAINT "ad_booking_bills_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_booking_bills" ADD CONSTRAINT "ad_booking_bills_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_booking_bills" ADD CONSTRAINT "ad_booking_bills_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "ad_booking_bills_number_uq" ON "ad_booking_bills" USING btree ("number");--> statement-breakpoint
CREATE INDEX "ad_booking_bills_booking_idx" ON "ad_booking_bills" USING btree ("booking_id","through_date");--> statement-breakpoint
CREATE INDEX "ad_booking_bills_supplier_idx" ON "ad_booking_bills" USING btree ("supplier_id","business_date");--> statement-breakpoint
CREATE INDEX "ad_booking_bills_branch_idx" ON "ad_booking_bills" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "ad_booking_bills_cancel_date_idx" ON "ad_booking_bills" USING btree ("cancel_business_date");--> statement-breakpoint
CREATE INDEX "ad_booking_bills_journal_entry_id_idx" ON "ad_booking_bills" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "ad_booking_bills_created_by_idx" ON "ad_booking_bills" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "ad_booking_bills_cancelled_by_idx" ON "ad_booking_bills" USING btree ("cancelled_by");--> statement-breakpoint
-- ADS-02 (D-225): the supplier portal reads its own ad bookings (not drafts), their proof of play
-- and their bills, under the supplier-portal role of migration 0050.
GRANT SELECT (id, number, branch_id, supplier_id, name, placement, status, starts_on, ends_on,
  pricing, amount_paisa, rate_per_thousand_paisa, guaranteed_units, slots, keywords, playlist_id,
  cancelled_at) ON ad_bookings TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT ON ad_booking_branches, ad_booking_products, ad_booking_bills
  TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (id, booking_id, position, duration_seconds, title) ON ad_booking_creatives
  TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (id, kind, booking_id, branch_id, business_date) ON ad_events
  TO supershop_supplier_portal;--> statement-breakpoint
GRANT SELECT (id, branch_id, playlist_id, business_date, played_ms, completed) ON display_plays
  TO supershop_supplier_portal;--> statement-breakpoint
ALTER TABLE ad_bookings ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY ad_bookings_portal ON ad_bookings FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id() AND status <> 'draft');--> statement-breakpoint
ALTER TABLE ad_booking_branches ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY ad_booking_branches_portal ON ad_booking_branches FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM ad_bookings b WHERE b.id = booking_id));--> statement-breakpoint
ALTER TABLE ad_booking_creatives ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY ad_booking_creatives_portal ON ad_booking_creatives FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM ad_bookings b WHERE b.id = booking_id));--> statement-breakpoint
ALTER TABLE ad_booking_products ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY ad_booking_products_portal ON ad_booking_products FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM ad_bookings b WHERE b.id = booking_id));--> statement-breakpoint
ALTER TABLE ad_events ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY ad_events_portal ON ad_events FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM ad_bookings b WHERE b.id = booking_id));--> statement-breakpoint
ALTER TABLE ad_booking_bills ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY ad_booking_bills_portal ON ad_booking_bills FOR SELECT TO supershop_supplier_portal
  USING (supplier_id = portal_supplier_id());--> statement-breakpoint
ALTER TABLE display_plays ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY display_plays_portal ON display_plays FOR SELECT TO supershop_supplier_portal
  USING (EXISTS (SELECT 1 FROM ad_bookings b WHERE b.playlist_id = display_plays.playlist_id));
