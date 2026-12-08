CREATE TYPE "public"."vat_rate_change_status" AS ENUM('pending', 'applied', 'rejected', 'cancelled');--> statement-breakpoint
CREATE TABLE "vat_rate_changes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"product_id" uuid NOT NULL,
	"old_vat_rate_bp" integer NOT NULL,
	"old_vat_exempt" boolean NOT NULL,
	"new_vat_rate_bp" integer NOT NULL,
	"new_vat_exempt" boolean NOT NULL,
	"reason" text NOT NULL,
	"status" "vat_rate_change_status" DEFAULT 'pending' NOT NULL,
	"created_by" uuid NOT NULL,
	"vat_approved_by" uuid,
	"vat_approved_at" timestamp with time zone,
	"finance_approved_by" uuid,
	"finance_approved_at" timestamp with time zone,
	"rejected_by" uuid,
	"rejected_at" timestamp with time zone,
	"reject_reason" text,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vat_rate_changes_rate_ck" CHECK ("vat_rate_changes"."new_vat_rate_bp" between 0 and 10000),
	CONSTRAINT "vat_rate_changes_differs_ck" CHECK ("vat_rate_changes"."new_vat_rate_bp" <> "vat_rate_changes"."old_vat_rate_bp" or "vat_rate_changes"."new_vat_exempt" <> "vat_rate_changes"."old_vat_exempt"),
	CONSTRAINT "vat_rate_changes_people_ck" CHECK ("vat_rate_changes"."vat_approved_by" is distinct from "vat_rate_changes"."created_by" and "vat_rate_changes"."finance_approved_by" is distinct from "vat_rate_changes"."created_by" and ("vat_rate_changes"."vat_approved_by" is null or "vat_rate_changes"."vat_approved_by" is distinct from "vat_rate_changes"."finance_approved_by")),
	CONSTRAINT "vat_rate_changes_applied_ck" CHECK (("vat_rate_changes"."status" = 'applied') = ("vat_rate_changes"."applied_at" is not null and "vat_rate_changes"."vat_approved_by" is not null and "vat_rate_changes"."finance_approved_by" is not null)),
	CONSTRAINT "vat_rate_changes_rejected_ck" CHECK (("vat_rate_changes"."status" = 'rejected') = ("vat_rate_changes"."rejected_by" is not null and "vat_rate_changes"."rejected_at" is not null and "vat_rate_changes"."reject_reason" is not null)),
	CONSTRAINT "vat_rate_changes_cancelled_ck" CHECK (("vat_rate_changes"."status" = 'cancelled') = ("vat_rate_changes"."cancelled_by" is not null and "vat_rate_changes"."cancelled_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "vat_rate_changes" ADD CONSTRAINT "vat_rate_changes_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_rate_changes" ADD CONSTRAINT "vat_rate_changes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_rate_changes" ADD CONSTRAINT "vat_rate_changes_vat_approved_by_users_id_fk" FOREIGN KEY ("vat_approved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_rate_changes" ADD CONSTRAINT "vat_rate_changes_finance_approved_by_users_id_fk" FOREIGN KEY ("finance_approved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_rate_changes" ADD CONSTRAINT "vat_rate_changes_rejected_by_users_id_fk" FOREIGN KEY ("rejected_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "vat_rate_changes" ADD CONSTRAINT "vat_rate_changes_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "vat_rate_changes_pending_uq" ON "vat_rate_changes" USING btree ("product_id") WHERE "vat_rate_changes"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "vat_rate_changes_product_idx" ON "vat_rate_changes" USING btree ("product_id","created_at");--> statement-breakpoint
CREATE INDEX "vat_rate_changes_created_by_idx" ON "vat_rate_changes" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "vat_rate_changes_vat_approved_by_idx" ON "vat_rate_changes" USING btree ("vat_approved_by");--> statement-breakpoint
CREATE INDEX "vat_rate_changes_finance_approved_by_idx" ON "vat_rate_changes" USING btree ("finance_approved_by");--> statement-breakpoint
CREATE INDEX "vat_rate_changes_rejected_by_idx" ON "vat_rate_changes" USING btree ("rejected_by");--> statement-breakpoint
CREATE INDEX "vat_rate_changes_cancelled_by_idx" ON "vat_rate_changes" USING btree ("cancelled_by");