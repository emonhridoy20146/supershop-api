CREATE TABLE "number_series_counters" (
	"id" uuid PRIMARY KEY NOT NULL,
	"series_id" uuid NOT NULL,
	"fiscal_year" smallint NOT NULL,
	"next_number" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "number_series_counters_series_fiscal_year_uq" UNIQUE("series_id","fiscal_year"),
	CONSTRAINT "number_series_counters_next_number_ck" CHECK ("number_series_counters"."next_number" >= 1),
	CONSTRAINT "number_series_counters_fiscal_year_ck" CHECK ("number_series_counters"."fiscal_year" between 2000 and 2999)
);
--> statement-breakpoint
ALTER TABLE "number_series" DROP CONSTRAINT "number_series_next_number_ck";--> statement-breakpoint
ALTER TABLE "number_series_counters" ADD CONSTRAINT "number_series_counters_series_id_number_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."number_series"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
-- ORG-16: each series now counts per fiscal year. Carry the current counters into the current
-- fiscal year (Asia/Dhaka date, the business's start month) so no number is issued twice.
INSERT INTO "number_series_counters" ("id", "series_id", "fiscal_year", "next_number")
SELECT gen_random_uuid(), s."id",
       (extract(year from d.today) - CASE WHEN extract(month from d.today) >= m.start_month THEN 0 ELSE 1 END)::smallint,
       s."next_number"
FROM "number_series" s
CROSS JOIN (SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date AS today) d
CROSS JOIN (SELECT coalesce((SELECT "fiscal_year_start_month" FROM "business" LIMIT 1), 7) AS start_month) m
WHERE s."next_number" > 1;--> statement-breakpoint
ALTER TABLE "number_series" DROP COLUMN "next_number";