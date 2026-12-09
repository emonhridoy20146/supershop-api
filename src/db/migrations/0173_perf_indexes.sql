DROP INDEX "journal_lines_account_date_idx";--> statement-breakpoint
CREATE INDEX "journal_entries_posted_at_idx" ON "journal_entries" USING btree ("posted_at","id");--> statement-breakpoint
CREATE INDEX "journal_entries_date_idx" ON "journal_entries" USING btree ("business_date","id");--> statement-breakpoint
CREATE INDEX "audit_log_at_seq_idx" ON "audit_log" USING btree ("at","seq");--> statement-breakpoint
CREATE INDEX "variants_sku_trgm_idx" ON "variants" USING gin ("sku" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "journal_lines_account_date_idx" ON "journal_lines" USING btree ("account_id","business_date","branch_id","debit_paisa","credit_paisa");