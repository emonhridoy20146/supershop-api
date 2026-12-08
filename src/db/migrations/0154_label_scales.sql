CREATE TYPE "public"."label_scale_load_status" AS ENUM('loaded', 'failed');--> statement-breakpoint
CREATE TYPE "public"."label_scale_vendor" AS ENUM('digi', 'cas', 'aclas', 'rongta', 'mettler_toledo', 'bizerba', 'dibal', 'generic');--> statement-breakpoint
CREATE TABLE "label_scale_loads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"scale_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"checksum" text NOT NULL,
	"status" "label_scale_load_status" NOT NULL,
	"plu_count" integer NOT NULL,
	"error" text,
	"bridge" text,
	"was_current" boolean NOT NULL,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reported_by" uuid,
	"api_key_id" uuid,
	CONSTRAINT "label_scale_loads_count_ck" CHECK ("label_scale_loads"."plu_count" >= 0),
	CONSTRAINT "label_scale_loads_error_ck" CHECK ("label_scale_loads"."status" <> 'failed' or "label_scale_loads"."error" is not null)
);
--> statement-breakpoint
CREATE TABLE "label_scales" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"vendor" "label_scale_vendor" NOT NULL,
	"model" text,
	"host" text,
	"port" integer,
	"category_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"plu_capacity" integer NOT NULL,
	"weighing_scale_id" uuid,
	"note" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"current_checksum" text,
	"current_plu_count" integer,
	"current_since" timestamp with time zone,
	"alerted_checksum" text,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "label_scales_branch_code_uq" UNIQUE("branch_id","code"),
	CONSTRAINT "label_scales_port_ck" CHECK ("label_scales"."port" is null or "label_scales"."port" between 1 and 65535),
	CONSTRAINT "label_scales_capacity_ck" CHECK ("label_scales"."plu_capacity" between 1 and 99999)
);
--> statement-breakpoint
CREATE TABLE "scale_plu_attributes" (
	"variant_id" uuid PRIMARY KEY NOT NULL,
	"label_name" text,
	"tare_milli" integer DEFAULT 0 NOT NULL,
	"use_by_days" integer,
	"label_text" text,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scale_plu_attributes_tare_ck" CHECK ("scale_plu_attributes"."tare_milli" between 0 and 9999),
	CONSTRAINT "scale_plu_attributes_use_by_ck" CHECK ("scale_plu_attributes"."use_by_days" is null or "scale_plu_attributes"."use_by_days" between 1 and 3650)
);
--> statement-breakpoint
ALTER TABLE "label_scale_loads" ADD CONSTRAINT "label_scale_loads_scale_id_label_scales_id_fk" FOREIGN KEY ("scale_id") REFERENCES "public"."label_scales"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "label_scale_loads" ADD CONSTRAINT "label_scale_loads_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "label_scale_loads" ADD CONSTRAINT "label_scale_loads_reported_by_users_id_fk" FOREIGN KEY ("reported_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "label_scales" ADD CONSTRAINT "label_scales_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "label_scales" ADD CONSTRAINT "label_scales_weighing_scale_id_weighing_scales_id_fk" FOREIGN KEY ("weighing_scale_id") REFERENCES "public"."weighing_scales"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "label_scales" ADD CONSTRAINT "label_scales_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "label_scales" ADD CONSTRAINT "label_scales_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "scale_plu_attributes" ADD CONSTRAINT "scale_plu_attributes_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "scale_plu_attributes" ADD CONSTRAINT "scale_plu_attributes_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "label_scale_loads_scale_idx" ON "label_scale_loads" USING btree ("scale_id","reported_at");--> statement-breakpoint
CREATE INDEX "label_scale_loads_branch_idx" ON "label_scale_loads" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "label_scale_loads_reported_by_idx" ON "label_scale_loads" USING btree ("reported_by");--> statement-breakpoint
CREATE INDEX "label_scales_weighing_scale_idx" ON "label_scales" USING btree ("weighing_scale_id");--> statement-breakpoint
CREATE INDEX "label_scales_created_by_idx" ON "label_scales" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "label_scales_updated_by_idx" ON "label_scales" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "scale_plu_attributes_updated_by_idx" ON "scale_plu_attributes" USING btree ("updated_by");--> statement-breakpoint
CREATE TRIGGER "label_scale_loads_append_only" BEFORE UPDATE OR DELETE ON "label_scale_loads" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
