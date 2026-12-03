CREATE TYPE "public"."final_settlement_status" AS ENUM('draft', 'approved', 'paid', 'cancelled');--> statement-breakpoint
CREATE TABLE "final_settlement_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"settlement_id" uuid NOT NULL,
	"code" text NOT NULL,
	"label" text NOT NULL,
	"amount_paisa" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "final_settlements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"separation_type" "separation_type" NOT NULL,
	"left_on" date NOT NULL,
	"service_years" integer NOT NULL,
	"gross_paisa" bigint NOT NULL,
	"deductions_paisa" bigint NOT NULL,
	"net_paisa" bigint NOT NULL,
	"status" "final_settlement_status" DEFAULT 'draft' NOT NULL,
	"pay_by_on" date NOT NULL,
	"note" text,
	"journal_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"approved_at" timestamp with time zone,
	"approved_by" uuid,
	"paid_at" timestamp with time zone,
	"payment_ref" text,
	CONSTRAINT "final_settlements_amounts_ck" CHECK ("final_settlements"."gross_paisa" >= 0 and "final_settlements"."deductions_paisa" >= 0 and "final_settlements"."net_paisa" = "final_settlements"."gross_paisa" - "final_settlements"."deductions_paisa"),
	CONSTRAINT "final_settlements_years_ck" CHECK ("final_settlements"."service_years" >= 0)
);
--> statement-breakpoint
DROP INDEX "payroll_runs_period_uq";--> statement-breakpoint
ALTER TABLE "payroll_runs" ADD COLUMN "festival_bonus" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "final_settlement_lines" ADD CONSTRAINT "final_settlement_lines_settlement_id_final_settlements_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."final_settlements"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "final_settlements" ADD CONSTRAINT "final_settlements_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "final_settlements" ADD CONSTRAINT "final_settlements_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "final_settlements" ADD CONSTRAINT "final_settlements_journal_entry_id_journal_entries_id_fk" FOREIGN KEY ("journal_entry_id") REFERENCES "public"."journal_entries"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "final_settlements" ADD CONSTRAINT "final_settlements_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "final_settlements" ADD CONSTRAINT "final_settlements_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "final_settlement_lines_settlement_idx" ON "final_settlement_lines" USING btree ("settlement_id");--> statement-breakpoint
CREATE UNIQUE INDEX "final_settlements_live_uq" ON "final_settlements" USING btree ("employee_id") WHERE "final_settlements"."status" <> 'cancelled';--> statement-breakpoint
CREATE INDEX "final_settlements_employee_id_idx" ON "final_settlements" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "final_settlements_branch_status_idx" ON "final_settlements" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "final_settlements_journal_entry_id_idx" ON "final_settlements" USING btree ("journal_entry_id");--> statement-breakpoint
CREATE INDEX "final_settlements_created_by_idx" ON "final_settlements" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "final_settlements_approved_by_idx" ON "final_settlements" USING btree ("approved_by");--> statement-breakpoint
CREATE UNIQUE INDEX "payroll_runs_period_uq" ON "payroll_runs" USING btree ("period",coalesce("branch_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "payroll_runs"."status" <> 'cancelled';