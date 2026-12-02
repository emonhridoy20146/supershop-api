CREATE TYPE "public"."attendance_source" AS ENUM('pos', 'phone', 'device', 'manual');--> statement-breakpoint
CREATE TYPE "public"."attendance_status" AS ENUM('present', 'late', 'absent', 'on_leave', 'holiday', 'pending');--> statement-breakpoint
CREATE TYPE "public"."employee_gender" AS ENUM('female', 'male', 'other');--> statement-breakpoint
CREATE TYPE "public"."employee_status" AS ENUM('active', 'on_leave', 'suspended', 'separated');--> statement-breakpoint
CREATE TYPE "public"."hr_case_status" AS ENUM('received', 'investigating', 'resolved', 'dismissed');--> statement-breakpoint
CREATE TYPE "public"."leave_request_status" AS ENUM('requested', 'approved', 'rejected', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."payroll_run_status" AS ENUM('draft', 'approved', 'paid', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."salary_component" AS ENUM('basic', 'house_rent', 'medical', 'conveyance', 'other', 'deduction');--> statement-breakpoint
CREATE TYPE "public"."salary_payment_method" AS ENUM('cash', 'bank', 'mfs');--> statement-breakpoint
CREATE TYPE "public"."separation_type" AS ENUM('resignation', 'termination', 'dismissal', 'retirement', 'death');--> statement-breakpoint
CREATE TABLE "attendance" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"work_date" date NOT NULL,
	"clock_in" timestamp with time zone,
	"clock_out" timestamp with time zone,
	"source" "attendance_source" NOT NULL,
	"lat" numeric(9, 6),
	"lng" numeric(9, 6),
	"status" "attendance_status" DEFAULT 'present' NOT NULL,
	"overtime_minutes" integer DEFAULT 0 NOT NULL,
	"note" text,
	"approved_at" timestamp with time zone,
	"approved_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_employee_day_uq" UNIQUE("employee_id","work_date"),
	CONSTRAINT "attendance_times_ck" CHECK ("attendance"."clock_out" is null or "attendance"."clock_in" is null or "attendance"."clock_out" > "attendance"."clock_in"),
	CONSTRAINT "attendance_overtime_ck" CHECK ("attendance"."overtime_minutes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "commission_earnings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"scheme_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"period" text NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"payslip_id" uuid,
	CONSTRAINT "commission_earnings_uq" UNIQUE("scheme_id","employee_id","period"),
	CONSTRAINT "commission_earnings_amount_ck" CHECK ("commission_earnings"."amount_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "commission_schemes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"rule" jsonb NOT NULL,
	"valid_from" date NOT NULL,
	"valid_to" date,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commission_schemes_dates_ck" CHECK ("commission_schemes"."valid_to" is null or "commission_schemes"."valid_to" >= "commission_schemes"."valid_from")
);
--> statement-breakpoint
CREATE TABLE "departments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "designations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"grade" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "employee_advances" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"given_on" date NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"recovered_paisa" bigint DEFAULT 0 NOT NULL,
	"monthly_recovery_paisa" bigint NOT NULL,
	"note" text,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "employee_advances_ck" CHECK ("employee_advances"."amount_paisa" > 0 and "employee_advances"."recovered_paisa" between 0 and "employee_advances"."amount_paisa" and "employee_advances"."monthly_recovery_paisa" > 0)
);
--> statement-breakpoint
CREATE TABLE "employee_consents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"granted_on" date NOT NULL,
	"revoked_on" date,
	"file_id" uuid,
	"recorded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_consents_kind_ck" CHECK ("employee_consents"."kind" in ('night_work', 'digital_wage')),
	CONSTRAINT "employee_consents_dates_ck" CHECK ("employee_consents"."revoked_on" is null or "employee_consents"."revoked_on" >= "employee_consents"."granted_on")
);
--> statement-breakpoint
CREATE TABLE "employee_documents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"title" text NOT NULL,
	"file_id" uuid NOT NULL,
	"expires_on" date,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"uploaded_by" uuid
);
--> statement-breakpoint
CREATE TABLE "employees" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"user_id" uuid,
	"name" text NOT NULL,
	"gender" "employee_gender",
	"date_of_birth" date,
	"phone" text,
	"email" text,
	"nid_no" text,
	"address" text,
	"emergency_contact" jsonb,
	"branch_id" uuid NOT NULL,
	"department_id" uuid,
	"designation_id" uuid,
	"joined_on" date NOT NULL,
	"left_on" date,
	"separation_type" "separation_type",
	"status" "employee_status" DEFAULT 'active' NOT NULL,
	"payment_method" "salary_payment_method" DEFAULT 'cash' NOT NULL,
	"bank_name" text,
	"bank_account_no" text,
	"mfs_provider" text,
	"mfs_number" text,
	"tin" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "employees_code_uq" UNIQUE("code"),
	CONSTRAINT "employees_separation_ck" CHECK (("employees"."status" = 'separated') = ("employees"."left_on" is not null and "employees"."separation_type" is not null)),
	CONSTRAINT "employees_left_ck" CHECK ("employees"."left_on" is null or "employees"."left_on" >= "employees"."joined_on")
);
--> statement-breakpoint
CREATE TABLE "holidays" (
	"id" uuid PRIMARY KEY NOT NULL,
	"date" date NOT NULL,
	"name" text NOT NULL,
	"branch_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr_case_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"case_id" uuid NOT NULL,
	"note" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"by" uuid
);
--> statement-breakpoint
CREATE TABLE "hr_cases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"received_on" date NOT NULL,
	"complainant_employee_id" uuid,
	"respondent_employee_id" uuid,
	"summary" text NOT NULL,
	"status" "hr_case_status" DEFAULT 'received' NOT NULL,
	"outcome" text,
	"closed_on" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "hr_cases_number_uq" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "leave_balances" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"leave_type_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"entitled_days" numeric(5, 1) NOT NULL,
	"taken_days" numeric(5, 1) DEFAULT '0' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_balances_uq" UNIQUE("employee_id","leave_type_id","year")
);
--> statement-breakpoint
CREATE TABLE "leave_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"leave_type_id" uuid NOT NULL,
	"from_date" date NOT NULL,
	"to_date" date NOT NULL,
	"days" numeric(5, 1) NOT NULL,
	"reason" text,
	"status" "leave_request_status" DEFAULT 'requested' NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requested_by" uuid,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"decision_note" text,
	CONSTRAINT "leave_requests_dates_ck" CHECK ("leave_requests"."to_date" >= "leave_requests"."from_date")
);
--> statement-breakpoint
CREATE TABLE "leave_types" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"days_per_year" integer NOT NULL,
	"is_paid" boolean DEFAULT true NOT NULL,
	"is_statutory" boolean DEFAULT false NOT NULL,
	"carry_forward" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "leave_types_code_uq" UNIQUE("code"),
	CONSTRAINT "leave_types_days_ck" CHECK ("leave_types"."days_per_year" between 0 and 366)
);
--> statement-breakpoint
CREATE TABLE "payroll_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"period" text NOT NULL,
	"branch_id" uuid,
	"status" "payroll_run_status" DEFAULT 'draft' NOT NULL,
	"gross_paisa" bigint DEFAULT 0 NOT NULL,
	"deductions_paisa" bigint DEFAULT 0 NOT NULL,
	"net_paisa" bigint DEFAULT 0 NOT NULL,
	"pay_by_on" date NOT NULL,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"approved_at" timestamp with time zone,
	"approved_by" uuid,
	"paid_at" timestamp with time zone,
	CONSTRAINT "payroll_runs_period_ck" CHECK ("payroll_runs"."period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "payroll_runs_amounts_ck" CHECK ("payroll_runs"."gross_paisa" >= 0 and "payroll_runs"."deductions_paisa" >= 0 and "payroll_runs"."net_paisa" = "payroll_runs"."gross_paisa" - "payroll_runs"."deductions_paisa")
);
--> statement-breakpoint
CREATE TABLE "payslip_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"payslip_id" uuid NOT NULL,
	"code" text NOT NULL,
	"label" text NOT NULL,
	"amount_paisa" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payslips" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"worked_days" numeric(5, 1) NOT NULL,
	"absent_days" numeric(5, 1) DEFAULT '0' NOT NULL,
	"overtime_minutes" integer DEFAULT 0 NOT NULL,
	"gross_paisa" bigint NOT NULL,
	"deductions_paisa" bigint NOT NULL,
	"net_paisa" bigint NOT NULL,
	"payment_method" "salary_payment_method" NOT NULL,
	"paid_at" timestamp with time zone,
	"payment_ref" text,
	CONSTRAINT "payslips_uq" UNIQUE("run_id","employee_id"),
	CONSTRAINT "payslips_amounts_ck" CHECK ("payslips"."gross_paisa" >= 0 and "payslips"."deductions_paisa" >= 0 and "payslips"."net_paisa" = "payslips"."gross_paisa" - "payslips"."deductions_paisa")
);
--> statement-breakpoint
CREATE TABLE "rosters" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"work_date" date NOT NULL,
	"shift_start" time NOT NULL,
	"shift_end" time NOT NULL,
	"ends_next_day" boolean DEFAULT false NOT NULL,
	"is_day_off" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "rosters_employee_day_uq" UNIQUE("employee_id","work_date"),
	CONSTRAINT "rosters_times_ck" CHECK ("rosters"."ends_next_day" or "rosters"."shift_end" > "rosters"."shift_start")
);
--> statement-breakpoint
CREATE TABLE "salary_components" (
	"id" uuid PRIMARY KEY NOT NULL,
	"structure_id" uuid NOT NULL,
	"component" "salary_component" NOT NULL,
	"label" text,
	"amount_paisa" bigint NOT NULL,
	CONSTRAINT "salary_components_amount_ck" CHECK ("salary_components"."amount_paisa" >= 0)
);
--> statement-breakpoint
CREATE TABLE "salary_structures" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "salary_structures_uq" UNIQUE("employee_id","effective_from")
);
--> statement-breakpoint
ALTER TABLE "attendance" ADD CONSTRAINT "attendance_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "attendance" ADD CONSTRAINT "attendance_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "attendance" ADD CONSTRAINT "attendance_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "commission_earnings" ADD CONSTRAINT "commission_earnings_scheme_id_commission_schemes_id_fk" FOREIGN KEY ("scheme_id") REFERENCES "public"."commission_schemes"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "commission_earnings" ADD CONSTRAINT "commission_earnings_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "commission_earnings" ADD CONSTRAINT "commission_earnings_payslip_id_payslips_id_fk" FOREIGN KEY ("payslip_id") REFERENCES "public"."payslips"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employee_advances" ADD CONSTRAINT "employee_advances_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employee_advances" ADD CONSTRAINT "employee_advances_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employee_advances" ADD CONSTRAINT "employee_advances_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employee_consents" ADD CONSTRAINT "employee_consents_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employee_consents" ADD CONSTRAINT "employee_consents_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employee_consents" ADD CONSTRAINT "employee_consents_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employee_documents" ADD CONSTRAINT "employee_documents_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employee_documents" ADD CONSTRAINT "employee_documents_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employee_documents" ADD CONSTRAINT "employee_documents_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_designation_id_designations_id_fk" FOREIGN KEY ("designation_id") REFERENCES "public"."designations"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "holidays" ADD CONSTRAINT "holidays_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "hr_case_events" ADD CONSTRAINT "hr_case_events_case_id_hr_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."hr_cases"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "hr_case_events" ADD CONSTRAINT "hr_case_events_by_users_id_fk" FOREIGN KEY ("by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "hr_cases" ADD CONSTRAINT "hr_cases_complainant_employee_id_employees_id_fk" FOREIGN KEY ("complainant_employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "hr_cases" ADD CONSTRAINT "hr_cases_respondent_employee_id_employees_id_fk" FOREIGN KEY ("respondent_employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "hr_cases" ADD CONSTRAINT "hr_cases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_leave_type_id_leave_types_id_fk" FOREIGN KEY ("leave_type_id") REFERENCES "public"."leave_types"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_leave_type_id_leave_types_id_fk" FOREIGN KEY ("leave_type_id") REFERENCES "public"."leave_types"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payslip_lines" ADD CONSTRAINT "payslip_lines_payslip_id_payslips_id_fk" FOREIGN KEY ("payslip_id") REFERENCES "public"."payslips"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payslips" ADD CONSTRAINT "payslips_run_id_payroll_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."payroll_runs"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "payslips" ADD CONSTRAINT "payslips_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rosters" ADD CONSTRAINT "rosters_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rosters" ADD CONSTRAINT "rosters_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "rosters" ADD CONSTRAINT "rosters_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "salary_components" ADD CONSTRAINT "salary_components_structure_id_salary_structures_id_fk" FOREIGN KEY ("structure_id") REFERENCES "public"."salary_structures"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "salary_structures" ADD CONSTRAINT "salary_structures_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "salary_structures" ADD CONSTRAINT "salary_structures_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "attendance_branch_day_idx" ON "attendance" USING btree ("branch_id","work_date");--> statement-breakpoint
CREATE INDEX "attendance_approved_by_idx" ON "attendance" USING btree ("approved_by");--> statement-breakpoint
CREATE INDEX "commission_earnings_employee_idx" ON "commission_earnings" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "commission_earnings_payslip_id_idx" ON "commission_earnings" USING btree ("payslip_id");--> statement-breakpoint
CREATE UNIQUE INDEX "departments_name_uq" ON "departments" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "designations_name_uq" ON "designations" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "employee_advances_employee_idx" ON "employee_advances" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "employee_advances_journal_entry_id_idx" ON "employee_advances" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "employee_advances_created_by_idx" ON "employee_advances" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "employee_consents_employee_idx" ON "employee_consents" USING btree ("employee_id","kind");--> statement-breakpoint
CREATE INDEX "employee_consents_file_id_idx" ON "employee_consents" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "employee_consents_recorded_by_idx" ON "employee_consents" USING btree ("recorded_by");--> statement-breakpoint
CREATE INDEX "employee_documents_employee_idx" ON "employee_documents" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "employee_documents_file_id_idx" ON "employee_documents" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "employee_documents_uploaded_by_idx" ON "employee_documents" USING btree ("uploaded_by");--> statement-breakpoint
CREATE UNIQUE INDEX "employees_user_uq" ON "employees" USING btree ("user_id") WHERE "employees"."user_id" is not null;--> statement-breakpoint
CREATE INDEX "employees_branch_status_idx" ON "employees" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "employees_department_id_idx" ON "employees" USING btree ("department_id");--> statement-breakpoint
CREATE INDEX "employees_designation_id_idx" ON "employees" USING btree ("designation_id");--> statement-breakpoint
CREATE INDEX "employees_created_by_idx" ON "employees" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "employees_updated_by_idx" ON "employees" USING btree ("updated_by");--> statement-breakpoint
CREATE UNIQUE INDEX "holidays_uq" ON "holidays" USING btree ("date",coalesce("branch_id", '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
CREATE INDEX "holidays_branch_id_idx" ON "holidays" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "hr_case_events_case_idx" ON "hr_case_events" USING btree ("case_id","at");--> statement-breakpoint
CREATE INDEX "hr_case_events_by_idx" ON "hr_case_events" USING btree ("by");--> statement-breakpoint
CREATE INDEX "hr_cases_status_idx" ON "hr_cases" USING btree ("status");--> statement-breakpoint
CREATE INDEX "hr_cases_complainant_idx" ON "hr_cases" USING btree ("complainant_employee_id");--> statement-breakpoint
CREATE INDEX "hr_cases_respondent_idx" ON "hr_cases" USING btree ("respondent_employee_id");--> statement-breakpoint
CREATE INDEX "hr_cases_created_by_idx" ON "hr_cases" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "leave_balances_leave_type_id_idx" ON "leave_balances" USING btree ("leave_type_id");--> statement-breakpoint
CREATE INDEX "leave_requests_employee_idx" ON "leave_requests" USING btree ("employee_id","from_date");--> statement-breakpoint
CREATE INDEX "leave_requests_status_idx" ON "leave_requests" USING btree ("status");--> statement-breakpoint
CREATE INDEX "leave_requests_leave_type_id_idx" ON "leave_requests" USING btree ("leave_type_id");--> statement-breakpoint
CREATE INDEX "leave_requests_requested_by_idx" ON "leave_requests" USING btree ("requested_by");--> statement-breakpoint
CREATE INDEX "leave_requests_decided_by_idx" ON "leave_requests" USING btree ("decided_by");--> statement-breakpoint
CREATE UNIQUE INDEX "payroll_runs_period_uq" ON "payroll_runs" USING btree ("period",coalesce("branch_id", '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
CREATE INDEX "payroll_runs_branch_id_idx" ON "payroll_runs" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "payroll_runs_journal_entry_id_idx" ON "payroll_runs" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "payroll_runs_created_by_idx" ON "payroll_runs" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "payroll_runs_approved_by_idx" ON "payroll_runs" USING btree ("approved_by");--> statement-breakpoint
CREATE INDEX "payslip_lines_payslip_idx" ON "payslip_lines" USING btree ("payslip_id");--> statement-breakpoint
CREATE INDEX "payslips_employee_idx" ON "payslips" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "rosters_branch_day_idx" ON "rosters" USING btree ("branch_id","work_date");--> statement-breakpoint
CREATE INDEX "rosters_created_by_idx" ON "rosters" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "salary_components_structure_idx" ON "salary_components" USING btree ("structure_id");--> statement-breakpoint
CREATE INDEX "salary_structures_created_by_idx" ON "salary_structures" USING btree ("created_by");--> statement-breakpoint
-- HRM-19: the case log is append-only.
CREATE TRIGGER hr_case_events_append_only BEFORE UPDATE OR DELETE ON hr_case_events
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
