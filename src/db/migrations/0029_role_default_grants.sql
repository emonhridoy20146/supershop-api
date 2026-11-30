CREATE TABLE "role_default_grants" (
	"role_id" uuid NOT NULL,
	"permission" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "role_default_grants_role_id_permission_pk" PRIMARY KEY("role_id","permission")
);
--> statement-breakpoint
ALTER TABLE "role_default_grants" ADD CONSTRAINT "role_default_grants_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "role_default_grants" ADD CONSTRAINT "role_default_grants_permission_permissions_key_fk" FOREIGN KEY ("permission") REFERENCES "public"."permissions"("key") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "role_default_grants_permission_idx" ON "role_default_grants" USING btree ("permission");--> statement-breakpoint
-- D-090: the defaults a system role already holds count as given, so the seed adds only the
-- defaults that are missing (e.g. the cashier's customer.view) and leaves the owner's edits.
INSERT INTO "role_default_grants" ("role_id", "permission")
SELECT rp."role_id", rp."permission"
FROM "role_permissions" rp
JOIN "roles" r ON r."id" = rp."role_id"
WHERE r."is_system"
ON CONFLICT DO NOTHING;
