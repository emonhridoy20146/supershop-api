CREATE TABLE "statutory_values" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"effective_from" date NOT NULL,
	"value" bigint NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "statutory_values_key_date_uq" UNIQUE("key","effective_from"),
	CONSTRAINT "statutory_values_value_ck" CHECK ("statutory_values"."value" >= 0)
);
--> statement-breakpoint
ALTER TABLE "statutory_values" ADD CONSTRAINT "statutory_values_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "statutory_values_created_by_idx" ON "statutory_values" USING btree ("created_by");--> statement-breakpoint
-- ORG-14: entries are never changed (SS003); removing one is the service's call (not yet in force).
CREATE TRIGGER statutory_values_immutable BEFORE UPDATE ON statutory_values
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update();
