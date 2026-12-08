CREATE TYPE "public"."dark_store_stage" AS ENUM('accept', 'pick', 'handover');--> statement-breakpoint
CREATE TYPE "public"."rider_trip_status" AS ENUM('planned', 'out', 'completed', 'cancelled');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'rider_trip';--> statement-breakpoint
CREATE TABLE "order_sla_breaches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"stage" "dark_store_stage" NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"detected_at" timestamp with time zone NOT NULL,
	CONSTRAINT "order_sla_breaches_stage_uq" UNIQUE("order_id","stage")
);
--> statement-breakpoint
CREATE TABLE "rider_trips" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"rider_id" uuid NOT NULL,
	"status" "rider_trip_status" DEFAULT 'planned' NOT NULL,
	"planned_m" integer,
	"created_by" uuid NOT NULL,
	"handed_over_at" timestamp with time zone,
	"handed_over_by" uuid,
	"completed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rider_trips_number_uq" UNIQUE("number"),
	CONSTRAINT "rider_trips_planned_m_ck" CHECK ("rider_trips"."planned_m" is null or "rider_trips"."planned_m" >= 0),
	CONSTRAINT "rider_trips_cancel_ck" CHECK (("rider_trips"."status" = 'cancelled') = ("rider_trips"."cancelled_at" is not null and "rider_trips"."cancel_reason" is not null)),
	CONSTRAINT "rider_trips_handover_ck" CHECK (("rider_trips"."handed_over_at" is null) = ("rider_trips"."handed_over_by" is null))
);
--> statement-breakpoint
CREATE TABLE "dark_store_slots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"bin_id" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "dark_store_slots_variant_uq" UNIQUE("branch_id","variant_id")
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "handover_bay" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "trip_id" uuid;--> statement-breakpoint
ALTER TABLE "order_sla_breaches" ADD CONSTRAINT "order_sla_breaches_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_sla_breaches" ADD CONSTRAINT "order_sla_breaches_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rider_trips" ADD CONSTRAINT "rider_trips_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rider_trips" ADD CONSTRAINT "rider_trips_rider_id_users_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rider_trips" ADD CONSTRAINT "rider_trips_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rider_trips" ADD CONSTRAINT "rider_trips_handed_over_by_users_id_fk" FOREIGN KEY ("handed_over_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dark_store_slots" ADD CONSTRAINT "dark_store_slots_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dark_store_slots" ADD CONSTRAINT "dark_store_slots_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dark_store_slots" ADD CONSTRAINT "dark_store_slots_bin_id_bins_id_fk" FOREIGN KEY ("bin_id") REFERENCES "public"."bins"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "dark_store_slots" ADD CONSTRAINT "dark_store_slots_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "order_sla_breaches_branch_idx" ON "order_sla_breaches" USING btree ("branch_id","due_at");--> statement-breakpoint
CREATE INDEX "rider_trips_branch_status_idx" ON "rider_trips" USING btree ("branch_id","status","created_at");--> statement-breakpoint
CREATE INDEX "rider_trips_rider_idx" ON "rider_trips" USING btree ("rider_id","status");--> statement-breakpoint
CREATE INDEX "rider_trips_created_by_idx" ON "rider_trips" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "rider_trips_handed_over_by_idx" ON "rider_trips" USING btree ("handed_over_by");--> statement-breakpoint
CREATE INDEX "dark_store_slots_bin_idx" ON "dark_store_slots" USING btree ("bin_id");--> statement-breakpoint
CREATE INDEX "dark_store_slots_variant_id_idx" ON "dark_store_slots" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "dark_store_slots_updated_by_idx" ON "dark_store_slots" USING btree ("updated_by");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_trip_id_rider_trips_id_fk" FOREIGN KEY ("trip_id") REFERENCES "public"."rider_trips"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "orders_trip_id_idx" ON "orders" USING btree ("trip_id");--> statement-breakpoint
CREATE TRIGGER "order_sla_breaches_append_only" BEFORE UPDATE OR DELETE ON "order_sla_breaches" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
