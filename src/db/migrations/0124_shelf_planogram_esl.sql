CREATE TYPE "public"."esl_change_kind" AS ENUM('added', 'changed', 'removed');--> statement-breakpoint
CREATE TYPE "public"."esl_label_status" AS ENUM('pending', 'shown', 'failed');--> statement-breakpoint
CREATE TYPE "public"."fixture_kind" AS ENUM('gondola', 'wall_shelf', 'endcap', 'chiller', 'freezer', 'counter', 'pegboard', 'pallet', 'dump_bin');--> statement-breakpoint
CREATE TABLE "esl_changes" (
	"branch_id" uuid NOT NULL,
	"seq" bigint NOT NULL,
	"kind" "esl_change_kind" NOT NULL,
	"variant_id" uuid NOT NULL,
	"content" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "esl_changes_pk" PRIMARY KEY("branch_id","seq"),
	CONSTRAINT "esl_changes_content_ck" CHECK (("esl_changes"."kind" = 'removed') = ("esl_changes"."content" is null))
);
--> statement-breakpoint
CREATE TABLE "esl_feeds" (
	"branch_id" uuid PRIMARY KEY NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"last_refresh_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "esl_labels" (
	"branch_id" uuid NOT NULL,
	"variant_id" uuid NOT NULL,
	"hash" text NOT NULL,
	"content" jsonb NOT NULL,
	"seq" bigint NOT NULL,
	"status" "esl_label_status" DEFAULT 'pending' NOT NULL,
	"changed_at" timestamp with time zone NOT NULL,
	"shown_at" timestamp with time zone,
	"failure" text,
	CONSTRAINT "esl_labels_pk" PRIMARY KEY("branch_id","variant_id"),
	CONSTRAINT "esl_labels_failure_ck" CHECK (("esl_labels"."status" = 'failed') = ("esl_labels"."failure" is not null))
);
--> statement-breakpoint
CREATE TABLE "planogram_positions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"fixture_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"bay" integer NOT NULL,
	"shelf" integer NOT NULL,
	"position" integer NOT NULL,
	"variant_id" uuid NOT NULL,
	"facings" integer NOT NULL,
	"depth" integer NOT NULL,
	"stack" integer DEFAULT 1 NOT NULL,
	"capacity_milli" bigint,
	"min_display_milli" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "planogram_positions_slot_uq" UNIQUE("fixture_id","bay","shelf","position"),
	CONSTRAINT "planogram_positions_slot_ck" CHECK ("planogram_positions"."bay" >= 1 and "planogram_positions"."shelf" >= 1 and "planogram_positions"."position" between 1 and 60),
	CONSTRAINT "planogram_positions_size_ck" CHECK ("planogram_positions"."facings" between 1 and 99 and "planogram_positions"."depth" between 1 and 99 and "planogram_positions"."stack" between 1 and 20),
	CONSTRAINT "planogram_positions_qty_ck" CHECK (("planogram_positions"."capacity_milli" is null or "planogram_positions"."capacity_milli" > 0) and ("planogram_positions"."min_display_milli" is null or "planogram_positions"."min_display_milli" >= 0))
);
--> statement-breakpoint
CREATE TABLE "shelf_fixtures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"kind" "fixture_kind" NOT NULL,
	"aisle" text,
	"bays" integer NOT NULL,
	"shelves_per_bay" integer NOT NULL,
	"location_id" uuid,
	"notes" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shelf_fixtures_branch_code_uq" UNIQUE("branch_id","code"),
	CONSTRAINT "shelf_fixtures_code_ck" CHECK ("shelf_fixtures"."code" ~ '^[A-Z0-9][A-Z0-9-]{0,15}$'),
	CONSTRAINT "shelf_fixtures_bays_ck" CHECK ("shelf_fixtures"."bays" between 1 and 50),
	CONSTRAINT "shelf_fixtures_shelves_ck" CHECK ("shelf_fixtures"."shelves_per_bay" between 1 and 20)
);
--> statement-breakpoint
ALTER TABLE "esl_changes" ADD CONSTRAINT "esl_changes_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "esl_changes" ADD CONSTRAINT "esl_changes_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "esl_feeds" ADD CONSTRAINT "esl_feeds_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "esl_labels" ADD CONSTRAINT "esl_labels_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "esl_labels" ADD CONSTRAINT "esl_labels_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "planogram_positions" ADD CONSTRAINT "planogram_positions_fixture_id_shelf_fixtures_id_fk" FOREIGN KEY ("fixture_id") REFERENCES "public"."shelf_fixtures"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "planogram_positions" ADD CONSTRAINT "planogram_positions_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "planogram_positions" ADD CONSTRAINT "planogram_positions_variant_id_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."variants"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_fixtures" ADD CONSTRAINT "shelf_fixtures_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_fixtures" ADD CONSTRAINT "shelf_fixtures_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_fixtures" ADD CONSTRAINT "shelf_fixtures_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "shelf_fixtures" ADD CONSTRAINT "shelf_fixtures_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "esl_changes_variant_idx" ON "esl_changes" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "esl_labels_variant_idx" ON "esl_labels" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "esl_labels_status_idx" ON "esl_labels" USING btree ("branch_id","status","changed_at");--> statement-breakpoint
CREATE INDEX "planogram_positions_variant_idx" ON "planogram_positions" USING btree ("branch_id","variant_id");--> statement-breakpoint
CREATE INDEX "planogram_positions_variant_fk_idx" ON "planogram_positions" USING btree ("variant_id");--> statement-breakpoint
CREATE INDEX "shelf_fixtures_location_idx" ON "shelf_fixtures" USING btree ("location_id");--> statement-breakpoint
CREATE INDEX "shelf_fixtures_created_by_idx" ON "shelf_fixtures" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "shelf_fixtures_updated_by_idx" ON "shelf_fixtures" USING btree ("updated_by");--> statement-breakpoint
CREATE TRIGGER "esl_changes_append_only" BEFORE UPDATE OR DELETE ON "esl_changes" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
