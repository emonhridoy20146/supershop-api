ALTER TABLE "loans" ADD COLUMN "repayment_method" text DEFAULT 'equal_principal' NOT NULL;--> statement-breakpoint
-- D-159 (Q-FIN1): loans made before keep the equal-principal schedules they were given; new ones default to EMI.
ALTER TABLE "loans" ALTER COLUMN "repayment_method" SET DEFAULT 'emi';--> statement-breakpoint
ALTER TABLE "loans" ADD CONSTRAINT "loans_repayment_method_ck" CHECK ("repayment_method" in ('emi', 'equal_principal'));