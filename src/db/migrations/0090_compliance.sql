CREATE TYPE "public"."compliance_task_status" AS ENUM('open', 'done', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."inspection_authority" AS ENUM('mobile_court', 'consumer_rights', 'bsti', 'bfsa', 'city_corporation', 'fire_service', 'vat', 'labour', 'environment', 'other');--> statement-breakpoint
CREATE TYPE "public"."inspection_outcome" AS ENUM('no_issue', 'warning', 'fine', 'sealed', 'other');--> statement-breakpoint
CREATE TYPE "public"."licence_kind" AS ENUM('trade_licence', 'fire_licence', 'bfsa_registration', 'bsti_packaging', 'dbid', 'environment_clearance', 'drug_licence', 'other');--> statement-breakpoint
CREATE TABLE "compliance_filings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"period" text NOT NULL,
	"legal_entity_id" uuid,
	"filed_on" date NOT NULL,
	"reference" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "compliance_filings_kind_ck" CHECK ("compliance_filings"."kind" in ('vat_return', 'tds_quarterly_return'))
);
--> statement-breakpoint
CREATE TABLE "compliance_tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"title" text NOT NULL,
	"branch_id" uuid,
	"due_on" date NOT NULL,
	"status" "compliance_task_status" DEFAULT 'open' NOT NULL,
	"assignee_user_id" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"closed_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "compliance_tasks_subject_ck" CHECK ("compliance_tasks"."subject_type" in ('licence', 'scale'))
);
--> statement-breakpoint
CREATE TABLE "inspections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"visited_on" date NOT NULL,
	"authority" "inspection_authority" NOT NULL,
	"officer_name" text,
	"case_no" text,
	"findings" text NOT NULL,
	"outcome" "inspection_outcome" NOT NULL,
	"fine_paisa" bigint DEFAULT 0 NOT NULL,
	"fine_payment_id" uuid,
	"fine_paid_on" date,
	"fine_reference" text,
	"fine_cash_account_id" uuid,
	"fine_journal_entry_id" uuid,
	"corrective_actions" text,
	"follow_up_on" date,
	"follow_up_closed_on" date,
	"follow_up_note" text,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inspections_fine_payment_uq" UNIQUE("fine_payment_id"),
	CONSTRAINT "inspections_fine_ck" CHECK ("inspections"."fine_paisa" >= 0 and ("inspections"."outcome" = 'fine') = ("inspections"."fine_paisa" > 0) and ("inspections"."fine_paid_on" is null or "inspections"."fine_paisa" > 0))
);
--> statement-breakpoint
CREATE TABLE "licences" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" "licence_kind" NOT NULL,
	"title" text NOT NULL,
	"number" text NOT NULL,
	"authority" text,
	"legal_entity_id" uuid,
	"branch_id" uuid,
	"issued_on" date,
	"expires_on" date,
	"renewal_lead_days" integer DEFAULT 60 NOT NULL,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"renews_licence_id" uuid,
	"renewed_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "licences_scope_ck" CHECK (("licences"."legal_entity_id" is null) <> ("licences"."branch_id" is null))
);
--> statement-breakpoint
CREATE TABLE "scale_verifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"scale_id" uuid NOT NULL,
	"verification_no" text NOT NULL,
	"verified_on" date NOT NULL,
	"expires_on" date NOT NULL,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"recorded_by" uuid
);
--> statement-breakpoint
CREATE TABLE "weighing_scales" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"serial_no" text NOT NULL,
	"make" text,
	"model" text,
	"capacity_milli" bigint,
	"location" text,
	"verification_no" text NOT NULL,
	"verified_on" date NOT NULL,
	"expires_on" date NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "weighing_scales_serial_uq" UNIQUE("serial_no")
);
--> statement-breakpoint
ALTER TABLE "compliance_filings" ADD CONSTRAINT "compliance_filings_legal_entity_id_legal_entities_id_fk" FOREIGN KEY ("legal_entity_id") REFERENCES "public"."legal_entities"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "compliance_filings" ADD CONSTRAINT "compliance_filings_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "compliance_tasks" ADD CONSTRAINT "compliance_tasks_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "compliance_tasks" ADD CONSTRAINT "compliance_tasks_assignee_user_id_users_id_fk" FOREIGN KEY ("assignee_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "compliance_tasks" ADD CONSTRAINT "compliance_tasks_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "inspections" ADD CONSTRAINT "inspections_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "inspections" ADD CONSTRAINT "inspections_fine_cash_account_id_cash_accounts_id_fk" FOREIGN KEY ("fine_cash_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "inspections" ADD CONSTRAINT "inspections_fine_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("fine_journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "inspections" ADD CONSTRAINT "inspections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "licences" ADD CONSTRAINT "licences_legal_entity_id_legal_entities_id_fk" FOREIGN KEY ("legal_entity_id") REFERENCES "public"."legal_entities"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "licences" ADD CONSTRAINT "licences_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "licences" ADD CONSTRAINT "licences_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "scale_verifications" ADD CONSTRAINT "scale_verifications_scale_id_weighing_scales_id_fk" FOREIGN KEY ("scale_id") REFERENCES "public"."weighing_scales"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "scale_verifications" ADD CONSTRAINT "scale_verifications_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "weighing_scales" ADD CONSTRAINT "weighing_scales_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "weighing_scales" ADD CONSTRAINT "weighing_scales_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "compliance_filings_uq" ON "compliance_filings" USING btree ("kind","period",coalesce("legal_entity_id", '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
CREATE INDEX "compliance_filings_legal_entity_id_idx" ON "compliance_filings" USING btree ("legal_entity_id");--> statement-breakpoint
CREATE INDEX "compliance_filings_created_by_idx" ON "compliance_filings" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "compliance_tasks_open_uq" ON "compliance_tasks" USING btree ("subject_type","subject_id") WHERE "compliance_tasks"."status" = 'open';--> statement-breakpoint
CREATE INDEX "compliance_tasks_status_due_idx" ON "compliance_tasks" USING btree ("status","due_on");--> statement-breakpoint
CREATE INDEX "compliance_tasks_branch_id_idx" ON "compliance_tasks" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "compliance_tasks_assignee_user_id_idx" ON "compliance_tasks" USING btree ("assignee_user_id");--> statement-breakpoint
CREATE INDEX "compliance_tasks_closed_by_idx" ON "compliance_tasks" USING btree ("closed_by");--> statement-breakpoint
CREATE INDEX "inspections_branch_visited_idx" ON "inspections" USING btree ("branch_id","visited_on");--> statement-breakpoint
CREATE INDEX "inspections_fine_cash_account_id_idx" ON "inspections" USING btree ("fine_cash_account_id");--> statement-breakpoint
CREATE INDEX "inspections_fine_journal_entry_id_idx" ON "inspections" USING btree ("fine_journal_entry_id");--> statement-breakpoint
CREATE INDEX "inspections_created_by_idx" ON "inspections" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "licences_branch_id_idx" ON "licences" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "licences_legal_entity_id_idx" ON "licences" USING btree ("legal_entity_id");--> statement-breakpoint
CREATE INDEX "licences_expires_idx" ON "licences" USING btree ("is_active","expires_on");--> statement-breakpoint
CREATE INDEX "licences_created_by_idx" ON "licences" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "scale_verifications_scale_idx" ON "scale_verifications" USING btree ("scale_id","verified_on");--> statement-breakpoint
CREATE INDEX "scale_verifications_recorded_by_idx" ON "scale_verifications" USING btree ("recorded_by");--> statement-breakpoint
CREATE INDEX "weighing_scales_branch_id_idx" ON "weighing_scales" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "weighing_scales_created_by_idx" ON "weighing_scales" USING btree ("created_by");--> statement-breakpoint
-- D-155: the verification history of scales is append-only.
CREATE TRIGGER scale_verifications_append_only BEFORE UPDATE OR DELETE ON scale_verifications FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
