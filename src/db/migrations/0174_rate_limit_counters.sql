CREATE TABLE "rate_limit_counters" (
	"key" text PRIMARY KEY NOT NULL,
	"hits" integer NOT NULL,
	"reset_at" timestamp with time zone NOT NULL,
	CONSTRAINT "rate_limit_counters_hits_ck" CHECK ("rate_limit_counters"."hits" >= 0),
	CONSTRAINT "rate_limit_counters_key_ck" CHECK ("rate_limit_counters"."key" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE INDEX "rate_limit_counters_reset_idx" ON "rate_limit_counters" USING btree ("reset_at");