CREATE TYPE "public"."credit_account_type" AS ENUM('institutional', 'staff', 'partner', 'household');--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "account_type" "credit_account_type" DEFAULT 'household' NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "allowed_branch_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "allowed_channels" "sale_channel"[] DEFAULT '{pos,online}'::sale_channel[] NOT NULL;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "max_per_sale_paisa" bigint;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD CONSTRAINT "credit_accounts_max_per_sale_ck" CHECK ("credit_accounts"."max_per_sale_paisa" > 0);--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD CONSTRAINT "credit_accounts_channels_ck" CHECK (cardinality("credit_accounts"."allowed_channels") > 0);