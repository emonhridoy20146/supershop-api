CREATE TYPE "public"."ad_booking_status" AS ENUM('draft', 'confirmed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."ad_event_kind" AS ENUM('impression', 'click');--> statement-breakpoint
CREATE TYPE "public"."ad_placement" AS ENUM('customer_display', 'in_store_screen', 'sponsored_product');--> statement-breakpoint
CREATE TYPE "public"."ad_pricing" AS ENUM('flat', 'per_thousand');--> statement-breakpoint
CREATE TYPE "public"."sponsored_slot" AS ENUM('search', 'category', 'home');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'ad_booking';--> statement-breakpoint
CREATE TABLE "ad_booking_branches" (
	"booking_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	CONSTRAINT "ad_booking_branches_booking_id_branch_id_pk" PRIMARY KEY("booking_id","branch_id")
);
--> statement-breakpoint
CREATE TABLE "ad_booking_creatives" (
	"id" uuid PRIMARY KEY NOT NULL,
	"booking_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"file_id" uuid NOT NULL,
	"duration_seconds" integer NOT NULL,
	"title" text,
	CONSTRAINT "ad_booking_creatives_duration_ck" CHECK ("ad_booking_creatives"."duration_seconds" between 3 and 300)
);
--> statement-breakpoint
CREATE TABLE "ad_booking_products" (
	"booking_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "ad_booking_products_booking_id_product_id_pk" PRIMARY KEY("booking_id","product_id")
);
--> statement-breakpoint
CREATE TABLE "ad_bookings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"name" text NOT NULL,
	"placement" "ad_placement" NOT NULL,
	"status" "ad_booking_status" DEFAULT 'draft' NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"pricing" "ad_pricing" NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"rate_per_thousand_paisa" bigint,
	"guaranteed_units" integer,
	"priority" integer DEFAULT 50 NOT NULL,
	"slots" "sponsored_slot"[] DEFAULT '{}'::sponsored_slot[] NOT NULL,
	"keywords" text[] DEFAULT '{}'::text[] NOT NULL,
	"playlist_id" uuid,
	"note" text,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ad_bookings_range_ck" CHECK ("ad_bookings"."starts_on" <= "ad_bookings"."ends_on"),
	CONSTRAINT "ad_bookings_amount_ck" CHECK ("ad_bookings"."amount_paisa" > 0),
	CONSTRAINT "ad_bookings_rate_ck" CHECK (("ad_bookings"."pricing"::text = 'flat') = ("ad_bookings"."rate_per_thousand_paisa" is null)
        and ("ad_bookings"."rate_per_thousand_paisa" is null or "ad_bookings"."rate_per_thousand_paisa" > 0)),
	CONSTRAINT "ad_bookings_units_ck" CHECK ("ad_bookings"."guaranteed_units" is null or "ad_bookings"."guaranteed_units" > 0),
	CONSTRAINT "ad_bookings_priority_ck" CHECK ("ad_bookings"."priority" between 0 and 100),
	CONSTRAINT "ad_bookings_playlist_ck" CHECK ("ad_bookings"."playlist_id" is null or "ad_bookings"."placement"::text <> 'sponsored_product'),
	CONSTRAINT "ad_bookings_status_ck" CHECK (("ad_bookings"."status"::text = 'draft' and "ad_bookings"."confirmed_at" is null and "ad_bookings"."cancelled_at" is null)
        or ("ad_bookings"."status"::text = 'confirmed' and "ad_bookings"."confirmed_at" is not null
          and "ad_bookings"."confirmed_by" is not null and "ad_bookings"."cancelled_at" is null)
        or ("ad_bookings"."status"::text = 'cancelled' and "ad_bookings"."cancelled_at" is not null
          and "ad_bookings"."cancelled_by" is not null and "ad_bookings"."cancel_reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "ad_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" "ad_event_kind" NOT NULL,
	"booking_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"slot" "sponsored_slot" NOT NULL,
	"impression_id" uuid,
	"occurred_at" timestamp with time zone NOT NULL,
	"business_date" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ad_events_click_ck" CHECK (("ad_events"."kind"::text = 'click') = ("ad_events"."impression_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "ad_booking_branches" ADD CONSTRAINT "ad_booking_branches_booking_id_ad_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."ad_bookings"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_booking_branches" ADD CONSTRAINT "ad_booking_branches_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_booking_creatives" ADD CONSTRAINT "ad_booking_creatives_booking_id_ad_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."ad_bookings"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_booking_creatives" ADD CONSTRAINT "ad_booking_creatives_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_booking_products" ADD CONSTRAINT "ad_booking_products_booking_id_ad_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."ad_bookings"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_booking_products" ADD CONSTRAINT "ad_booking_products_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_bookings" ADD CONSTRAINT "ad_bookings_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_bookings" ADD CONSTRAINT "ad_bookings_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_bookings" ADD CONSTRAINT "ad_bookings_playlist_id_display_playlists_id_fk" FOREIGN KEY ("playlist_id") REFERENCES "public"."display_playlists"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_bookings" ADD CONSTRAINT "ad_bookings_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_bookings" ADD CONSTRAINT "ad_bookings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_bookings" ADD CONSTRAINT "ad_bookings_confirmed_by_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_bookings" ADD CONSTRAINT "ad_bookings_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_events" ADD CONSTRAINT "ad_events_booking_id_ad_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."ad_bookings"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_events" ADD CONSTRAINT "ad_events_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_events" ADD CONSTRAINT "ad_events_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "ad_events" ADD CONSTRAINT "ad_events_impression_id_ad_events_id_fk" FOREIGN KEY ("impression_id") REFERENCES "public"."ad_events"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "ad_booking_branches_branch_idx" ON "ad_booking_branches" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "ad_booking_creatives_booking_idx" ON "ad_booking_creatives" USING btree ("booking_id","position");--> statement-breakpoint
CREATE INDEX "ad_booking_creatives_file_id_idx" ON "ad_booking_creatives" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "ad_booking_products_product_idx" ON "ad_booking_products" USING btree ("product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ad_bookings_number_uq" ON "ad_bookings" USING btree ("number");--> statement-breakpoint
CREATE UNIQUE INDEX "ad_bookings_playlist_uq" ON "ad_bookings" USING btree ("playlist_id");--> statement-breakpoint
CREATE INDEX "ad_bookings_branch_idx" ON "ad_bookings" USING btree ("branch_id","starts_on");--> statement-breakpoint
CREATE INDEX "ad_bookings_supplier_idx" ON "ad_bookings" USING btree ("supplier_id","starts_on");--> statement-breakpoint
CREATE INDEX "ad_bookings_live_idx" ON "ad_bookings" USING btree ("placement","status","starts_on","ends_on");--> statement-breakpoint
CREATE INDEX "ad_bookings_created_by_idx" ON "ad_bookings" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "ad_bookings_updated_by_idx" ON "ad_bookings" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "ad_bookings_confirmed_by_idx" ON "ad_bookings" USING btree ("confirmed_by");--> statement-breakpoint
CREATE INDEX "ad_bookings_cancelled_by_idx" ON "ad_bookings" USING btree ("cancelled_by");--> statement-breakpoint
CREATE INDEX "ad_events_booking_idx" ON "ad_events" USING btree ("booking_id","kind","business_date");--> statement-breakpoint
CREATE INDEX "ad_events_branch_idx" ON "ad_events" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "ad_events_product_idx" ON "ad_events" USING btree ("product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ad_events_click_uq" ON "ad_events" USING btree ("impression_id");--> statement-breakpoint
CREATE TRIGGER "ad_events_append_only" BEFORE UPDATE OR DELETE ON "ad_events" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
