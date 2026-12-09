ALTER TABLE "job_runs" ADD COLUMN "correlation_id" text;--> statement-breakpoint
CREATE INDEX "job_runs_correlation_idx" ON "job_runs" USING btree ("correlation_id");