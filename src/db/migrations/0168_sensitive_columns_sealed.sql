ALTER TABLE "salary_components" ALTER COLUMN "amount_paisa" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "attendance" ADD COLUMN "location_enc" text;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "bank_account_no_enc" text;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "mfs_number_enc" text;--> statement-breakpoint
ALTER TABLE "salary_components" ADD COLUMN "amount_enc" text;--> statement-breakpoint
ALTER TABLE "attendance" ADD CONSTRAINT "attendance_sealed_ck" CHECK ("attendance"."lat" is null or "attendance"."location_enc" is null);--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_sealed_ck" CHECK (("employees"."bank_account_no" is null or "employees"."bank_account_no_enc" is null) and ("employees"."mfs_number" is null or "employees"."mfs_number_enc" is null));--> statement-breakpoint
ALTER TABLE "salary_components" ADD CONSTRAINT "salary_components_sealed_ck" CHECK (num_nonnulls("salary_components"."amount_paisa", "salary_components"."amount_enc") = 1);