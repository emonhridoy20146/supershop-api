CREATE TYPE "public"."courier_location_level" AS ENUM('city', 'zone', 'area');--> statement-breakpoint
CREATE TYPE "public"."courier_risk_level" AS ENUM('low', 'medium', 'high', 'unknown');--> statement-breakpoint
ALTER TYPE "public"."courier_provider" ADD VALUE 'ecourier';--> statement-breakpoint
CREATE TABLE "courier_location_maps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"courier" "courier_provider" NOT NULL,
	"district" text NOT NULL,
	"upazila" text,
	"area" text,
	"city_id" text,
	"zone_id" text,
	"area_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "courier_location_maps_place_ck" CHECK (("courier_location_maps"."area" is null or "courier_location_maps"."upazila" is not null)
        and num_nonnulls("courier_location_maps"."city_id", "courier_location_maps"."zone_id", "courier_location_maps"."area_id") > 0)
);
--> statement-breakpoint
CREATE TABLE "courier_locations" (
	"courier" "courier_provider" NOT NULL,
	"level" "courier_location_level" NOT NULL,
	"external_id" text NOT NULL,
	"name" text NOT NULL,
	"parent_id" text,
	"postcode" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"synced_at" timestamp with time zone NOT NULL,
	CONSTRAINT "courier_locations_courier_level_external_id_pk" PRIMARY KEY("courier","level","external_id")
);
--> statement-breakpoint
CREATE TABLE "courier_risk_checks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"provider" "courier_provider" NOT NULL,
	"phone" text NOT NULL,
	"parcels" integer NOT NULL,
	"delivered" integer NOT NULL,
	"returned" integer NOT NULL,
	"success_bp" integer,
	"level" "courier_risk_level" NOT NULL,
	"note" text,
	"checked_by" uuid,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "courier_risk_checks_counts_ck" CHECK ("courier_risk_checks"."parcels" >= 0 and "courier_risk_checks"."delivered" >= 0 and "courier_risk_checks"."returned" >= 0
        and coalesce("courier_risk_checks"."success_bp" between 0 and 10000, true))
);
--> statement-breakpoint
ALTER TABLE "courier_bookings" ADD COLUMN "risk_check_id" uuid;--> statement-breakpoint
ALTER TABLE "courier_bookings" ADD COLUMN "risk_accepted_by" uuid;--> statement-breakpoint
ALTER TABLE "courier_location_maps" ADD CONSTRAINT "courier_location_maps_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_location_maps" ADD CONSTRAINT "courier_location_maps_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_risk_checks" ADD CONSTRAINT "courier_risk_checks_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_risk_checks" ADD CONSTRAINT "courier_risk_checks_checked_by_users_id_fk" FOREIGN KEY ("checked_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "courier_location_maps_place_uq" ON "courier_location_maps" USING btree ("courier",lower("district"),lower(coalesce("upazila", '')),lower(coalesce("area", '')));--> statement-breakpoint
CREATE INDEX "courier_location_maps_created_by_idx" ON "courier_location_maps" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "courier_location_maps_updated_by_idx" ON "courier_location_maps" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "courier_locations_parent_idx" ON "courier_locations" USING btree ("courier","level","parent_id");--> statement-breakpoint
CREATE INDEX "courier_risk_checks_phone_idx" ON "courier_risk_checks" USING btree ("phone","checked_at");--> statement-breakpoint
CREATE INDEX "courier_risk_checks_branch_idx" ON "courier_risk_checks" USING btree ("branch_id","checked_at");--> statement-breakpoint
CREATE INDEX "courier_risk_checks_checked_by_idx" ON "courier_risk_checks" USING btree ("checked_by");--> statement-breakpoint
ALTER TABLE "courier_bookings" ADD CONSTRAINT "courier_bookings_risk_check_id_courier_risk_checks_id_fk" FOREIGN KEY ("risk_check_id") REFERENCES "public"."courier_risk_checks"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "courier_bookings" ADD CONSTRAINT "courier_bookings_risk_accepted_by_users_id_fk" FOREIGN KEY ("risk_accepted_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "courier_bookings_risk_check_id_idx" ON "courier_bookings" USING btree ("risk_check_id");--> statement-breakpoint
CREATE INDEX "courier_bookings_risk_accepted_by_idx" ON "courier_bookings" USING btree ("risk_accepted_by");--> statement-breakpoint
CREATE TRIGGER "courier_risk_checks_append_only" BEFORE UPDATE OR DELETE ON "courier_risk_checks" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
