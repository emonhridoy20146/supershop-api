CREATE TABLE "legal_entities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"legal_name" text,
	"bin" text,
	"tin" text,
	"trade_licence_no" text,
	"address" text,
	"phone" text,
	"vat_registered" boolean DEFAULT false NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "legal_entities_code_uq" UNIQUE("code"),
	CONSTRAINT "legal_entities_code_ck" CHECK ("legal_entities"."code" ~ '^[A-Z0-9]{2,8}$'),
	CONSTRAINT "legal_entities_bin_ck" CHECK ("legal_entities"."bin" ~ '^[0-9]{9}([0-9]{4})?$'),
	CONSTRAINT "legal_entities_default_active_ck" CHECK (not "legal_entities"."is_default" or "legal_entities"."is_active")
);
--> statement-breakpoint
-- ORG-13 (D-146): the main entity, named after the business; every existing branch joins it.
INSERT INTO "legal_entities" ("id", "code", "name", "is_default")
VALUES (uuid_v7(), 'MAIN', coalesce((SELECT "name" FROM "business" LIMIT 1), 'Main entity'), true);--> statement-breakpoint
ALTER TABLE "branches" ADD COLUMN "legal_entity_id" uuid DEFAULT null;--> statement-breakpoint
UPDATE "branches" SET "legal_entity_id" = (SELECT "id" FROM "legal_entities" WHERE "is_default");--> statement-breakpoint
ALTER TABLE "branches" ALTER COLUMN "legal_entity_id" SET NOT NULL;--> statement-breakpoint
-- A branch inserted without an entity belongs to the main one (created when missing).
CREATE OR REPLACE FUNCTION assign_default_legal_entity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  main uuid;
BEGIN
  IF NEW.legal_entity_id IS NULL THEN
    SELECT id INTO main FROM legal_entities WHERE is_default;
    IF main IS NULL THEN
      INSERT INTO legal_entities (id, code, name, is_default)
      VALUES (uuid_v7(), 'MAIN', coalesce((SELECT name FROM business LIMIT 1), 'Main entity'), true)
      ON CONFLICT DO NOTHING;
      SELECT id INTO main FROM legal_entities WHERE is_default;
    END IF;
    NEW.legal_entity_id := main;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER branches_default_legal_entity BEFORE INSERT ON "branches"
FOR EACH ROW EXECUTE FUNCTION assign_default_legal_entity();--> statement-breakpoint
ALTER TABLE "legal_entities" ADD CONSTRAINT "legal_entities_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "legal_entities" ADD CONSTRAINT "legal_entities_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "legal_entities_default_uq" ON "legal_entities" USING btree ("is_default") WHERE "legal_entities"."is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "legal_entities_bin_uq" ON "legal_entities" USING btree ("bin") WHERE "legal_entities"."bin" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "legal_entities_name_lower_uq" ON "legal_entities" USING btree (lower("name"));--> statement-breakpoint
CREATE INDEX "legal_entities_created_by_idx" ON "legal_entities" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "legal_entities_updated_by_idx" ON "legal_entities" USING btree ("updated_by");--> statement-breakpoint
ALTER TABLE "branches" ADD CONSTRAINT "branches_legal_entity_id_legal_entities_id_fk" FOREIGN KEY ("legal_entity_id") REFERENCES "public"."legal_entities"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "branches_legal_entity_id_idx" ON "branches" USING btree ("legal_entity_id");--> statement-breakpoint
GRANT SELECT ON legal_entities TO supershop_supplier_portal;
