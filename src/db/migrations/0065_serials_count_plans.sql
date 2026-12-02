CREATE TYPE "public"."serial_event" AS ENUM('received', 'registered', 'sold', 'returned', 'restocked', 'moved', 'corrected', 'scrapped');--> statement-breakpoint
CREATE TABLE "serial_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"serial_id" uuid NOT NULL,
	"event" serial_event NOT NULL,
	"branch_id" uuid NOT NULL,
	"ref_type" text,
	"ref_id" uuid,
	"note" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid
);
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "track_serial" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "warranty_months" smallint;--> statement-breakpoint
ALTER TABLE "serial_events" ADD CONSTRAINT "serial_events_serial_id_serials_id_fk" FOREIGN KEY ("serial_id") REFERENCES "public"."serials"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "serial_events" ADD CONSTRAINT "serial_events_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "serial_events" ADD CONSTRAINT "serial_events_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "serial_events_serial_idx" ON "serial_events" USING btree ("serial_id","at");--> statement-breakpoint
CREATE INDEX "serial_events_branch_id_idx" ON "serial_events" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "serial_events_ref_idx" ON "serial_events" USING btree ("ref_type","ref_id");--> statement-breakpoint
CREATE INDEX "serial_events_created_by_idx" ON "serial_events" USING btree ("created_by");--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_warranty_ck" CHECK ("products"."warranty_months" between 1 and 120);--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_serial_piece_ck" CHECK (not "products"."track_serial" or "products"."sale_type" = 'piece');--> statement-breakpoint
-- WMS-11: the serial history is append-only (docs/03 §1).
CREATE TRIGGER serial_events_append_only BEFORE UPDATE OR DELETE ON "serial_events"
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
