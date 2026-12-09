CREATE TYPE "public"."breach_notice_method" AS ENUM('sms', 'email', 'letter', 'phone_call', 'in_person', 'public_notice');--> statement-breakpoint
CREATE TYPE "public"."breach_risk" AS ENUM('low', 'medium', 'high');--> statement-breakpoint
CREATE TYPE "public"."breach_status" AS ENUM('open', 'assessed', 'contained', 'closed');--> statement-breakpoint
CREATE TYPE "public"."lawful_basis" AS ENUM('consent', 'contract', 'legal_obligation', 'vital_interests', 'public_task', 'legitimate_interests');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'breach_incident';--> statement-breakpoint
CREATE TABLE "breach_incident_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"incident_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"note" text,
	"by" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "breach_incident_events_kind_ck" CHECK ("breach_incident_events"."kind" in ('reported', 'assessed', 'authority_notified', 'subjects_notified', 'contained', 'note', 'closed'))
);
--> statement-breakpoint
CREATE TABLE "breach_incidents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"status" "breach_status" DEFAULT 'open' NOT NULL,
	"risk" "breach_risk",
	"data_classes" text[] NOT NULL,
	"subjects_affected" integer,
	"detected_at" timestamp with time zone NOT NULL,
	"reported_by" uuid NOT NULL,
	"authority_due_at" timestamp with time zone NOT NULL,
	"authority_notified_at" timestamp with time zone,
	"authority_reference" text,
	"subjects_notified_at" timestamp with time zone,
	"subjects_notice_method" "breach_notice_method",
	"subjects_notified" integer,
	"closed_at" timestamp with time zone,
	"lessons" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "breach_incidents_number_uq" UNIQUE("number"),
	CONSTRAINT "breach_incidents_authority_ck" CHECK (num_nulls("breach_incidents"."authority_notified_at", "breach_incidents"."authority_reference") in (0, 2)),
	CONSTRAINT "breach_incidents_subjects_ck" CHECK (num_nulls("breach_incidents"."subjects_notified_at", "breach_incidents"."subjects_notice_method", "breach_incidents"."subjects_notified") in (0, 3)),
	CONSTRAINT "breach_incidents_closed_ck" CHECK (("breach_incidents"."status" = 'closed') = ("breach_incidents"."closed_at" is not null and "breach_incidents"."lessons" is not null)),
	CONSTRAINT "breach_incidents_counts_ck" CHECK (coalesce("breach_incidents"."subjects_affected", 0) >= 0 and coalesce("breach_incidents"."subjects_notified", 0) >= 0)
);
--> statement-breakpoint
CREATE TABLE "processing_activities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"activity_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"name" text NOT NULL,
	"purpose" text NOT NULL,
	"lawful_basis" "lawful_basis" NOT NULL,
	"subjects" text[] NOT NULL,
	"data_classes" text[] NOT NULL,
	"recipients" text[] NOT NULL,
	"transfers_abroad" text,
	"retention" text NOT NULL,
	"security_measures" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"change_note" text,
	"retired_reason" text,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processing_activities_version_ck" CHECK ("processing_activities"."version" >= 1),
	CONSTRAINT "processing_activities_lists_ck" CHECK (cardinality("processing_activities"."subjects") > 0 and cardinality("processing_activities"."data_classes") > 0)
);
--> statement-breakpoint
ALTER TABLE "breach_incident_events" ADD CONSTRAINT "breach_incident_events_incident_id_breach_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."breach_incidents"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "breach_incident_events" ADD CONSTRAINT "breach_incident_events_by_users_id_fk" FOREIGN KEY ("by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "breach_incidents" ADD CONSTRAINT "breach_incidents_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "breach_incidents" ADD CONSTRAINT "breach_incidents_reported_by_users_id_fk" FOREIGN KEY ("reported_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "processing_activities" ADD CONSTRAINT "processing_activities_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "processing_activities" ADD CONSTRAINT "processing_activities_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "breach_incident_events_incident_idx" ON "breach_incident_events" USING btree ("incident_id","at");--> statement-breakpoint
CREATE INDEX "breach_incident_events_by_idx" ON "breach_incident_events" USING btree ("by");--> statement-breakpoint
CREATE INDEX "breach_incidents_status_idx" ON "breach_incidents" USING btree ("status","authority_due_at");--> statement-breakpoint
CREATE INDEX "breach_incidents_branch_id_idx" ON "breach_incidents" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "breach_incidents_reported_by_idx" ON "breach_incidents" USING btree ("reported_by");--> statement-breakpoint
CREATE UNIQUE INDEX "processing_activities_version_uq" ON "processing_activities" USING btree ("activity_id","version");--> statement-breakpoint
CREATE INDEX "processing_activities_owner_id_idx" ON "processing_activities" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "processing_activities_recorded_by_idx" ON "processing_activities" USING btree ("recorded_by");--> statement-breakpoint
CREATE TRIGGER "processing_activities_append_only" BEFORE UPDATE OR DELETE ON "processing_activities" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER "breach_incident_events_append_only" BEFORE UPDATE OR DELETE ON "breach_incident_events" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();--> statement-breakpoint
CREATE TRIGGER "breach_incidents_no_delete" BEFORE DELETE ON "breach_incidents" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
