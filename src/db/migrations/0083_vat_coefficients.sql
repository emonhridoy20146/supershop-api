CREATE TYPE "public"."value_addition_kind" AS ENUM('labour', 'utilities', 'rent', 'packaging', 'transport', 'overhead', 'profit', 'other');--> statement-breakpoint
CREATE TYPE "public"."vat_coefficient_status" AS ENUM('draft', 'submitted', 'superseded', 'cancelled');--> statement-breakpoint
CREATE TABLE "vat_coefficient_inputs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"coefficient_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"variant_id" uuid NOT NULL,
	"qty_milli" bigint NOT NULL,
	"wastage_bp" integer NOT NULL,
	"gross_qty_milli" bigint NOT NULL,
	"unit_cost_paisa" bigint NOT NULL,
	"amount_paisa" bigint NOT NULL,
	CONSTRAINT "vat_coefficient_inputs_line_uq" UNIQUE("coefficient_id","line_no"),
	CONSTRAINT "vat_coefficient_inputs_variant_uq" UNIQUE("coefficient_id","variant_id"),
	CONSTRAINT "vat_coefficient_inputs_ck" CHECK ("vat_coefficient_inputs"."qty_milli" > 0 and "vat_coefficient_inputs"."wastage_bp" between 0 and 5000 and "vat_coefficient_inputs"."unit_cost_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "vat_coefficient_value_additions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"coefficient_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"kind" "value_addition_kind" NOT NULL,
	"description" text,
	"amount_paisa" bigint NOT NULL,
	CONSTRAINT "vat_coefficient_value_additions_line_uq" UNIQUE("coefficient_id","line_no"),
	CONSTRAINT "vat_coefficient_value_additions_ck" CHECK ("vat_coefficient_value_additions"."amount_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "vat_coefficients" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"output_variant_id" uuid NOT NULL,
	"output_qty_milli" bigint NOT NULL,
	"vat_rate_bp" integer NOT NULL,
	"effective_from" date NOT NULL,
	"status" "vat_coefficient_status" DEFAULT 'draft' NOT NULL,
	"input_total_paisa" bigint NOT NULL,
	"value_addition_total_paisa" bigint NOT NULL,
	"batch_total_paisa" bigint NOT NULL,
	"unit_price_paisa" bigint NOT NULL,
	"value_addition_bp" integer NOT NULL,
	"note" text,
	"submitted_on" date,
	"submission_ref" text,
	"submitted_at" timestamp with time zone,
	"submitted_by" uuid,
	"superseded_by_id" uuid,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vat_coefficients_ck" CHECK ("vat_coefficients"."output_qty_milli" > 0 and "vat_coefficients"."unit_price_paisa" >= 0 and "vat_coefficients"."vat_rate_bp" between 0 and 10000),
	CONSTRAINT "vat_coefficients_submitted_ck" CHECK (("vat_coefficients"."status" in ('submitted', 'superseded')) = ("vat_coefficients"."submitted_on" is not null))
);
--> statement-breakpoint
ALTER TABLE "vat_coefficient_inputs" ADD CONSTRAINT "vat_coefficient_inputs_coefficient_id_vat_coefficients_id_fk" FOREIGN KEY ("coefficient_id") REFERENCES "public"."vat_coefficients"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_coefficient_inputs" ADD CONSTRAINT "vat_coefficient_inputs_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_coefficient_value_additions" ADD CONSTRAINT "vat_coefficient_value_additions_coefficient_id_vat_coefficients_id_fk" FOREIGN KEY ("coefficient_id") REFERENCES "public"."vat_coefficients"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_coefficients" ADD CONSTRAINT "vat_coefficients_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_coefficients" ADD CONSTRAINT "vat_coefficients_output_variant_id_variants_id_fk" FOREIGN KEY ("output_variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_coefficients" ADD CONSTRAINT "vat_coefficients_submitted_by_users_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_coefficients" ADD CONSTRAINT "vat_coefficients_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "vat_coefficient_inputs_variant_id_idx" ON "vat_coefficient_inputs" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "vat_coefficients_branch_output_idx" ON "vat_coefficients" USING btree ("branch_id","output_variant_id");--> statement-breakpoint
CREATE INDEX "vat_coefficients_output_variant_id_idx" ON "vat_coefficients" USING btree ("output_variant_id");--> statement-breakpoint
CREATE INDEX "vat_coefficients_submitted_by_idx" ON "vat_coefficients" USING btree ("submitted_by");--> statement-breakpoint
CREATE INDEX "vat_coefficients_created_by_idx" ON "vat_coefficients" USING btree ("created_by");--> statement-breakpoint
-- D-151: at most one declaration in force per item and production branch.
CREATE UNIQUE INDEX "vat_coefficients_in_force_uq" ON "vat_coefficients" ("branch_id", "output_variant_id") WHERE "status" = 'submitted';
