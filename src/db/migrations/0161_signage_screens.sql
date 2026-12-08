CREATE TYPE "public"."display_surface" AS ENUM('customer_display', 'in_store_screen');--> statement-breakpoint
CREATE TYPE "public"."signage_orientation" AS ENUM('landscape', 'portrait');--> statement-breakpoint
CREATE TABLE "signage_screens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"name" text NOT NULL,
	"location" text,
	"orientation" "signage_orientation" DEFAULT 'landscape' NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_play_at" timestamp with time zone,
	"silent_alerted_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "display_playlists" ADD COLUMN "surfaces" "display_surface"[] DEFAULT '{customer_display}'::display_surface[] NOT NULL;--> statement-breakpoint
ALTER TABLE "display_plays" ADD COLUMN "screen_id" uuid;--> statement-breakpoint
ALTER TABLE "signage_screens" ADD CONSTRAINT "signage_screens_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "signage_screens" ADD CONSTRAINT "signage_screens_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "signage_screens" ADD CONSTRAINT "signage_screens_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "signage_screens_name_uq" ON "signage_screens" USING btree ("branch_id",lower("name"));--> statement-breakpoint
CREATE INDEX "signage_screens_created_by_idx" ON "signage_screens" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "signage_screens_updated_by_idx" ON "signage_screens" USING btree ("updated_by");--> statement-breakpoint
ALTER TABLE "display_plays" ADD CONSTRAINT "display_plays_screen_id_signage_screens_id_fk" FOREIGN KEY ("screen_id") REFERENCES "public"."signage_screens"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "display_plays_screen_idx" ON "display_plays" USING btree ("screen_id","business_date");--> statement-breakpoint
ALTER TABLE "display_playlists" ADD CONSTRAINT "display_playlists_surfaces_ck" CHECK (cardinality("display_playlists"."surfaces") >= 1);--> statement-breakpoint
ALTER TABLE "display_plays" ADD CONSTRAINT "display_plays_source_ck" CHECK ("display_plays"."terminal_id" is null or "display_plays"."screen_id" is null);