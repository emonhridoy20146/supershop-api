CREATE TYPE "public"."shelf_finding_kind" AS ENUM('gap', 'low_facings', 'misplaced', 'unknown_item', 'label_missing', 'price_mismatch');--> statement-breakpoint
CREATE TYPE "public"."shelf_finding_status" AS ENUM('open', 'fixed', 'cleared', 'dismissed');--> statement-breakpoint
ALTER TYPE "public"."task_source" ADD VALUE 'shelf_camera';--> statement-breakpoint
CREATE TABLE "shelf_cameras" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"vendor" text NOT NULL,
	"fixture_id" uuid NOT NULL,
	"bays" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"last_capture_at" timestamp with time zone,
	"silent_alerted_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shelf_cameras_branch_code_uq" UNIQUE("branch_id","code")
);
--> statement-breakpoint
CREATE TABLE "shelf_captures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"camera_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"fixture_id" uuid NOT NULL,
	"captured_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"image_ref" text,
	"slots" jsonb NOT NULL,
	"planned_slots" integer NOT NULL,
	"checked_slots" integer NOT NULL,
	"on_shelf_slots" integer NOT NULL,
	"findings" jsonb NOT NULL,
	"new_findings" integer NOT NULL,
	"cleared_findings" integer NOT NULL,
	"task_id" uuid,
	"reported_by" uuid,
	"api_key_id" uuid,
	CONSTRAINT "shelf_captures_slots_ck" CHECK ("shelf_captures"."on_shelf_slots" between 0 and "shelf_captures"."checked_slots" and "shelf_captures"."checked_slots" <= "shelf_captures"."planned_slots")
);
--> statement-breakpoint
CREATE TABLE "shelf_findings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"camera_id" uuid NOT NULL,
	"fixture_id" uuid NOT NULL,
	"bay" integer NOT NULL,
	"shelf" integer NOT NULL,
	"position" integer NOT NULL,
	"kind" "shelf_finding_kind" NOT NULL,
	"status" "shelf_finding_status" DEFAULT 'open' NOT NULL,
	"expected_variant_id" uuid,
	"seen_variant_id" uuid,
	"seen_code" text,
	"facings_expected" integer,
	"facings_seen" integer,
	"label_price_paisa" bigint,
	"till_price_paisa" bigint,
	"on_hand_milli" bigint,
	"first_capture_id" uuid NOT NULL,
	"last_capture_id" uuid NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"task_id" uuid,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shelf_findings_resolved_ck" CHECK (("shelf_findings"."status" = 'open') = ("shelf_findings"."resolved_at" is null))
);
--> statement-breakpoint
ALTER TABLE "shelf_cameras" ADD CONSTRAINT "shelf_cameras_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_cameras" ADD CONSTRAINT "shelf_cameras_fixture_id_shelf_fixtures_id_fk" FOREIGN KEY ("fixture_id") REFERENCES "public"."shelf_fixtures"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_cameras" ADD CONSTRAINT "shelf_cameras_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_cameras" ADD CONSTRAINT "shelf_cameras_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_captures" ADD CONSTRAINT "shelf_captures_camera_id_shelf_cameras_id_fk" FOREIGN KEY ("camera_id") REFERENCES "public"."shelf_cameras"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_captures" ADD CONSTRAINT "shelf_captures_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_captures" ADD CONSTRAINT "shelf_captures_fixture_id_shelf_fixtures_id_fk" FOREIGN KEY ("fixture_id") REFERENCES "public"."shelf_fixtures"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_captures" ADD CONSTRAINT "shelf_captures_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_captures" ADD CONSTRAINT "shelf_captures_reported_by_users_id_fk" FOREIGN KEY ("reported_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_findings" ADD CONSTRAINT "shelf_findings_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_findings" ADD CONSTRAINT "shelf_findings_camera_id_shelf_cameras_id_fk" FOREIGN KEY ("camera_id") REFERENCES "public"."shelf_cameras"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_findings" ADD CONSTRAINT "shelf_findings_fixture_id_shelf_fixtures_id_fk" FOREIGN KEY ("fixture_id") REFERENCES "public"."shelf_fixtures"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_findings" ADD CONSTRAINT "shelf_findings_expected_variant_id_variants_id_fk" FOREIGN KEY ("expected_variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_findings" ADD CONSTRAINT "shelf_findings_seen_variant_id_variants_id_fk" FOREIGN KEY ("seen_variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_findings" ADD CONSTRAINT "shelf_findings_first_capture_id_shelf_captures_id_fk" FOREIGN KEY ("first_capture_id") REFERENCES "public"."shelf_captures"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_findings" ADD CONSTRAINT "shelf_findings_last_capture_id_shelf_captures_id_fk" FOREIGN KEY ("last_capture_id") REFERENCES "public"."shelf_captures"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_findings" ADD CONSTRAINT "shelf_findings_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_findings" ADD CONSTRAINT "shelf_findings_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "shelf_cameras_fixture_idx" ON "shelf_cameras" USING btree ("fixture_id");--> statement-breakpoint
CREATE INDEX "shelf_cameras_created_by_idx" ON "shelf_cameras" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "shelf_cameras_updated_by_idx" ON "shelf_cameras" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "shelf_captures_camera_idx" ON "shelf_captures" USING btree ("camera_id","captured_at");--> statement-breakpoint
CREATE INDEX "shelf_captures_branch_idx" ON "shelf_captures" USING btree ("branch_id","captured_at");--> statement-breakpoint
CREATE INDEX "shelf_captures_fixture_idx" ON "shelf_captures" USING btree ("fixture_id");--> statement-breakpoint
CREATE INDEX "shelf_captures_task_idx" ON "shelf_captures" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "shelf_captures_reported_by_idx" ON "shelf_captures" USING btree ("reported_by");--> statement-breakpoint
CREATE UNIQUE INDEX "shelf_findings_open_uq" ON "shelf_findings" USING btree ("fixture_id","bay","shelf","position","kind") WHERE "shelf_findings"."status" = 'open';--> statement-breakpoint
CREATE INDEX "shelf_findings_branch_status_idx" ON "shelf_findings" USING btree ("branch_id","status","first_seen_at");--> statement-breakpoint
CREATE INDEX "shelf_findings_camera_idx" ON "shelf_findings" USING btree ("camera_id");--> statement-breakpoint
CREATE INDEX "shelf_findings_expected_idx" ON "shelf_findings" USING btree ("expected_variant_id");--> statement-breakpoint
CREATE INDEX "shelf_findings_seen_idx" ON "shelf_findings" USING btree ("seen_variant_id");--> statement-breakpoint
CREATE INDEX "shelf_findings_first_capture_idx" ON "shelf_findings" USING btree ("first_capture_id");--> statement-breakpoint
CREATE INDEX "shelf_findings_last_capture_idx" ON "shelf_findings" USING btree ("last_capture_id");--> statement-breakpoint
CREATE INDEX "shelf_findings_task_idx" ON "shelf_findings" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "shelf_findings_resolved_by_idx" ON "shelf_findings" USING btree ("resolved_by");--> statement-breakpoint
CREATE TRIGGER "shelf_captures_append_only" BEFORE UPDATE OR DELETE ON "shelf_captures" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
