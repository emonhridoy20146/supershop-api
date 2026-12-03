CREATE TABLE "hr_committee_members" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid,
	"name" text NOT NULL,
	"gender" "employee_gender" NOT NULL,
	"role" text NOT NULL,
	"organisation" text,
	"phone" text,
	"from_date" date NOT NULL,
	"to_date" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "hr_committee_members_role_ck" CHECK ("hr_committee_members"."role" in ('chair', 'member', 'external_member')),
	CONSTRAINT "hr_committee_members_dates_ck" CHECK ("hr_committee_members"."to_date" is null or "hr_committee_members"."to_date" >= "hr_committee_members"."from_date")
);
--> statement-breakpoint
ALTER TABLE "hr_cases" ADD COLUMN "complainant_name" text;--> statement-breakpoint
ALTER TABLE "hr_cases" ADD COLUMN "respondent_name" text;--> statement-breakpoint
ALTER TABLE "hr_cases" ADD COLUMN "due_on" date;--> statement-breakpoint
ALTER TABLE "hr_cases" ADD COLUMN "extended" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "hr_committee_members" ADD CONSTRAINT "hr_committee_members_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "hr_committee_members" ADD CONSTRAINT "hr_committee_members_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "hr_committee_members_employee_id_idx" ON "hr_committee_members" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "hr_committee_members_created_by_idx" ON "hr_committee_members" USING btree ("created_by");--> statement-breakpoint
-- D-153: complaint case numbers (HC-000001).
CREATE SEQUENCE IF NOT EXISTS hr_case_number_seq;
