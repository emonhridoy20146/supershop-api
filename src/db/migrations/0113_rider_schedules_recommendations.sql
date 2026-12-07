CREATE TYPE "public"."delivery_proof_type" AS ENUM('otp', 'photo');--> statement-breakpoint
CREATE TYPE "public"."order_schedule_frequency" AS ENUM('once', 'weekly', 'fortnightly', 'monthly');--> statement-breakpoint
CREATE TYPE "public"."order_schedule_run_outcome" AS ENUM('placed', 'partial', 'failed', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."order_schedule_status" AS ENUM('active', 'paused', 'ended', 'cancelled');--> statement-breakpoint
ALTER TYPE "public"."file_purpose" ADD VALUE 'delivery_proof';--> statement-breakpoint
ALTER TYPE "public"."order_source" ADD VALUE 'schedule';--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'order_delivery_code';--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'order_schedule_placed';--> statement-breakpoint
ALTER TYPE "public"."sms_template_key" ADD VALUE 'order_schedule_failed';--> statement-breakpoint
CREATE TABLE "order_schedule_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"schedule_id" uuid NOT NULL,
	"line_no" smallint NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"substitution" "substitution_preference",
	CONSTRAINT "order_schedule_lines_qty_ck" CHECK ("order_schedule_lines"."qty_milli" > 0)
);
--> statement-breakpoint
CREATE TABLE "order_schedule_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"schedule_id" uuid NOT NULL,
	"run_on" date NOT NULL,
	"outcome" "order_schedule_run_outcome" NOT NULL,
	"order_id" uuid,
	"message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_schedule_runs_order_ck" CHECK (("order_schedule_runs"."outcome" in ('placed', 'partial')) = ("order_schedule_runs"."order_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "order_schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"name" text NOT NULL,
	"fulfilment" "order_fulfilment" NOT NULL,
	"address" jsonb,
	"slot_id" uuid,
	"payment_method" "order_payment_method" NOT NULL,
	"substitution_preference" "substitution_preference" DEFAULT 'call_me' NOT NULL,
	"note" text,
	"frequency" "order_schedule_frequency" NOT NULL,
	"status" "order_schedule_status" DEFAULT 'active' NOT NULL,
	"next_run_on" date,
	"ends_on" date,
	"skip_next" boolean DEFAULT false NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_schedules_address_ck" CHECK ("order_schedules"."fulfilment" = 'pickup' or "order_schedules"."address" is not null),
	CONSTRAINT "order_schedules_next_ck" CHECK (("order_schedules"."status" in ('active', 'paused')) = ("order_schedules"."next_run_on" is not null))
);
--> statement-breakpoint
CREATE TABLE "product_affinities" (
	"product_id" uuid NOT NULL,
	"related_product_id" uuid NOT NULL,
	"pair_count" integer NOT NULL,
	"confidence_bp" integer NOT NULL,
	"lift_bp" integer NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "product_affinities_product_id_related_product_id_pk" PRIMARY KEY("product_id","related_product_id"),
	CONSTRAINT "product_affinities_pair_ck" CHECK ("product_affinities"."product_id" <> "product_affinities"."related_product_id")
);
--> statement-breakpoint
CREATE TABLE "rider_locations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rider_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"lat_e_6" integer NOT NULL,
	"lng_e_6" integer NOT NULL,
	"accuracy_m" integer,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "rider_locations_accuracy_ck" CHECK ("rider_locations"."accuracy_m" is null or "rider_locations"."accuracy_m" >= 0)
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "delivery_otp_hash" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "delivery_otp_attempts" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "delivery_proof" "delivery_proof_type";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "delivery_proof_file_id" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "delivered_location" jsonb;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "route_position" smallint;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "schedule_id" uuid;--> statement-breakpoint
ALTER TABLE "order_schedule_lines" ADD CONSTRAINT "order_schedule_lines_schedule_id_order_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."order_schedules"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_schedule_lines" ADD CONSTRAINT "order_schedule_lines_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_schedule_runs" ADD CONSTRAINT "order_schedule_runs_schedule_id_order_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."order_schedules"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_schedule_runs" ADD CONSTRAINT "order_schedule_runs_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_schedules" ADD CONSTRAINT "order_schedules_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_schedules" ADD CONSTRAINT "order_schedules_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_schedules" ADD CONSTRAINT "order_schedules_slot_id_delivery_slots_id_fk" FOREIGN KEY ("slot_id") REFERENCES "public"."delivery_slots"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "order_schedules" ADD CONSTRAINT "order_schedules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "product_affinities" ADD CONSTRAINT "product_affinities_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "product_affinities" ADD CONSTRAINT "product_affinities_related_product_id_products_id_fk" FOREIGN KEY ("related_product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rider_locations" ADD CONSTRAINT "rider_locations_rider_id_users_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rider_locations" ADD CONSTRAINT "rider_locations_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "order_schedule_lines_no_uq" ON "order_schedule_lines" USING btree ("schedule_id","line_no");--> statement-breakpoint
CREATE UNIQUE INDEX "order_schedule_lines_variant_uq" ON "order_schedule_lines" USING btree ("schedule_id","variant_id");--> statement-breakpoint
CREATE INDEX "order_schedule_lines_variant_id_idx" ON "order_schedule_lines" USING btree ("variant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "order_schedule_runs_day_uq" ON "order_schedule_runs" USING btree ("schedule_id","run_on");--> statement-breakpoint
CREATE INDEX "order_schedule_runs_order_id_idx" ON "order_schedule_runs" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "order_schedules_customer_idx" ON "order_schedules" USING btree ("customer_id","status");--> statement-breakpoint
CREATE INDEX "order_schedules_branch_idx" ON "order_schedules" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "order_schedules_due_idx" ON "order_schedules" USING btree ("status","next_run_on");--> statement-breakpoint
CREATE INDEX "order_schedules_slot_id_idx" ON "order_schedules" USING btree ("slot_id");--> statement-breakpoint
CREATE INDEX "order_schedules_created_by_idx" ON "order_schedules" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "product_affinities_related_idx" ON "product_affinities" USING btree ("related_product_id");--> statement-breakpoint
CREATE INDEX "rider_locations_rider_idx" ON "rider_locations" USING btree ("rider_id","recorded_at");--> statement-breakpoint
CREATE INDEX "rider_locations_branch_idx" ON "rider_locations" USING btree ("branch_id","recorded_at");--> statement-breakpoint
CREATE INDEX "rider_locations_recorded_idx" ON "rider_locations" USING btree ("recorded_at");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_delivery_proof_file_id_files_id_fk" FOREIGN KEY ("delivery_proof_file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_schedule_id_order_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."order_schedules"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "orders_delivery_proof_file_id_idx" ON "orders" USING btree ("delivery_proof_file_id");--> statement-breakpoint
CREATE INDEX "orders_schedule_id_idx" ON "orders" USING btree ("schedule_id");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_delivery_proof_ck" CHECK (("orders"."delivery_proof" = 'photo') = ("orders"."delivery_proof_file_id" is not null));