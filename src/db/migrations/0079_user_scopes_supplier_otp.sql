ALTER TYPE "public"."otp_purpose" ADD VALUE 'supplier_login';--> statement-breakpoint
CREATE TABLE "user_legal_entities" (
	"user_id" uuid NOT NULL,
	"legal_entity_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "user_legal_entities_user_id_legal_entity_id_pk" PRIMARY KEY("user_id","legal_entity_id")
);
--> statement-breakpoint
CREATE TABLE "user_regions" (
	"user_id" uuid NOT NULL,
	"region_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "user_regions_user_id_region_id_pk" PRIMARY KEY("user_id","region_id")
);
--> statement-breakpoint
ALTER TABLE "user_legal_entities" ADD CONSTRAINT "user_legal_entities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "user_legal_entities" ADD CONSTRAINT "user_legal_entities_legal_entity_id_legal_entities_id_fk" FOREIGN KEY ("legal_entity_id") REFERENCES "public"."legal_entities"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "user_legal_entities" ADD CONSTRAINT "user_legal_entities_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "user_regions" ADD CONSTRAINT "user_regions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "user_regions" ADD CONSTRAINT "user_regions_region_id_regions_id_fk" FOREIGN KEY ("region_id") REFERENCES "public"."regions"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "user_regions" ADD CONSTRAINT "user_regions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "user_legal_entities_legal_entity_id_idx" ON "user_legal_entities" USING btree ("legal_entity_id");--> statement-breakpoint
CREATE INDEX "user_legal_entities_created_by_idx" ON "user_legal_entities" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "user_regions_region_id_idx" ON "user_regions" USING btree ("region_id");--> statement-breakpoint
CREATE INDEX "user_regions_created_by_idx" ON "user_regions" USING btree ("created_by");