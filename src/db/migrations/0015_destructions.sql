CREATE TYPE "public"."destruction_method" AS ENUM('incineration', 'burial', 'chemical', 'crushing', 'authority', 'other');--> statement-breakpoint
CREATE TYPE "public"."destruction_reason" AS ENUM('expired', 'damaged', 'recalled', 'unsafe', 'other');--> statement-breakpoint
CREATE TYPE "public"."destruction_status" AS ENUM('draft', 'posted', 'rejected');--> statement-breakpoint
CREATE TABLE "destruction_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"destruction_id" uuid NOT NULL,
	"line_no" integer NOT NULL,
	"variant_id" uuid NOT NULL,
	"batch_id" uuid,
	"qty_milli" bigint NOT NULL,
	"unit_cost_paisa" bigint,
	"value_paisa" bigint,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "destruction_items_line_uq" UNIQUE("destruction_id","line_no"),
	CONSTRAINT "destruction_items_qty_ck" CHECK ("destruction_items"."qty_milli" > 0),
	CONSTRAINT "destruction_items_cost_ck" CHECK ("destruction_items"."unit_cost_paisa" >= 0 and "destruction_items"."value_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "destructions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"number" text,
	"status" "destruction_status" DEFAULT 'draft' NOT NULL,
	"reason" "destruction_reason" NOT NULL,
	"method" "destruction_method" NOT NULL,
	"method_note" text,
	"destroyed_on" date NOT NULL,
	"witnesses" jsonb NOT NULL,
	"authority_ref" text,
	"location_id" uuid NOT NULL,
	"attachment_file_id" uuid,
	"notes" text,
	"business_date" date,
	"value_paisa" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"approval_note" text,
	"rejected_by" uuid,
	"rejected_at" timestamp with time zone,
	"reject_reason" text,
	CONSTRAINT "destructions_number_uq" UNIQUE("number"),
	CONSTRAINT "destructions_posted_ck" CHECK (("destructions"."status" = 'posted') = ("destructions"."number" is not null and "destructions"."approved_at" is not null and "destructions"."business_date" is not null and "destructions"."value_paisa" is not null)),
	CONSTRAINT "destructions_value_ck" CHECK ("destructions"."value_paisa" >= 0)
);
--> statement-breakpoint
ALTER TABLE "destruction_items" ADD CONSTRAINT "destruction_items_destruction_id_destructions_id_fk" FOREIGN KEY ("destruction_id") REFERENCES "public"."destructions"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "destruction_items" ADD CONSTRAINT "destruction_items_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "destruction_items" ADD CONSTRAINT "destruction_items_batch_id_stock_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."stock_batches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "destructions" ADD CONSTRAINT "destructions_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "destructions" ADD CONSTRAINT "destructions_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "destructions" ADD CONSTRAINT "destructions_attachment_file_id_files_id_fk" FOREIGN KEY ("attachment_file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "destructions" ADD CONSTRAINT "destructions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "destructions" ADD CONSTRAINT "destructions_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "destructions" ADD CONSTRAINT "destructions_rejected_by_users_id_fk" FOREIGN KEY ("rejected_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "destruction_items_variant_id_idx" ON "destruction_items" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "destruction_items_batch_id_idx" ON "destruction_items" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "destructions_branch_idx" ON "destructions" USING btree ("branch_id","created_at");--> statement-breakpoint
CREATE INDEX "destructions_destroyed_on_idx" ON "destructions" USING btree ("branch_id","destroyed_on");--> statement-breakpoint
CREATE INDEX "destructions_location_id_idx" ON "destructions" USING btree ("location_id");--> statement-breakpoint
CREATE INDEX "destructions_attachment_file_id_idx" ON "destructions" USING btree ("attachment_file_id");--> statement-breakpoint
CREATE INDEX "destructions_created_by_idx" ON "destructions" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "destructions_approved_by_idx" ON "destructions" USING btree ("approved_by");--> statement-breakpoint
CREATE INDEX "destructions_rejected_by_idx" ON "destructions" USING btree ("rejected_by");--> statement-breakpoint
-- Only drafts may be deleted; posted and rejected records stay in the register.
CREATE TRIGGER destructions_no_posted_delete BEFORE DELETE ON destructions
  FOR EACH ROW EXECUTE FUNCTION reject_posted_delete('status', 'draft');--> statement-breakpoint
CREATE TRIGGER destruction_items_no_posted_delete BEFORE DELETE ON destruction_items
  FOR EACH ROW EXECUTE FUNCTION reject_posted_line_delete('destructions', 'destruction_id', 'draft');
