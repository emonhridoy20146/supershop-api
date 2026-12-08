CREATE TABLE "display_playlist_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"playlist_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"file_id" uuid NOT NULL,
	"duration_seconds" integer NOT NULL,
	"title" text,
	"removed_at" timestamp with time zone,
	CONSTRAINT "display_playlist_items_duration_ck" CHECK ("display_playlist_items"."duration_seconds" between 3 and 300)
);
--> statement-breakpoint
CREATE TABLE "display_playlist_schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"playlist_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"branch_id" uuid,
	"weekly" jsonb NOT NULL,
	"starts_on" date,
	"ends_on" date,
	"priority" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "display_playlist_schedules_range_ck" CHECK ("display_playlist_schedules"."starts_on" is null or "display_playlist_schedules"."ends_on" is null or "display_playlist_schedules"."starts_on" <= "display_playlist_schedules"."ends_on"),
	CONSTRAINT "display_playlist_schedules_priority_ck" CHECK ("display_playlist_schedules"."priority" between 0 and 100)
);
--> statement-breakpoint
CREATE TABLE "display_playlists" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "display_plays" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"terminal_id" uuid,
	"playlist_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"business_date" date NOT NULL,
	"played_ms" integer NOT NULL,
	"completed" boolean NOT NULL,
	"recorded_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "display_plays_played_ck" CHECK ("display_plays"."played_ms" between 0 and 3600000)
);
--> statement-breakpoint
ALTER TABLE "display_playlist_items" ADD CONSTRAINT "display_playlist_items_playlist_id_display_playlists_id_fk" FOREIGN KEY ("playlist_id") REFERENCES "public"."display_playlists"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "display_playlist_items" ADD CONSTRAINT "display_playlist_items_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "display_playlist_schedules" ADD CONSTRAINT "display_playlist_schedules_playlist_id_display_playlists_id_fk" FOREIGN KEY ("playlist_id") REFERENCES "public"."display_playlists"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "display_playlist_schedules" ADD CONSTRAINT "display_playlist_schedules_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "display_playlists" ADD CONSTRAINT "display_playlists_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "display_playlists" ADD CONSTRAINT "display_playlists_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "display_plays" ADD CONSTRAINT "display_plays_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "display_plays" ADD CONSTRAINT "display_plays_terminal_id_terminals_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "display_plays" ADD CONSTRAINT "display_plays_playlist_id_display_playlists_id_fk" FOREIGN KEY ("playlist_id") REFERENCES "public"."display_playlists"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "display_plays" ADD CONSTRAINT "display_plays_item_id_display_playlist_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."display_playlist_items"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "display_plays" ADD CONSTRAINT "display_plays_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "display_plays" ADD CONSTRAINT "display_plays_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "display_playlist_items_playlist_idx" ON "display_playlist_items" USING btree ("playlist_id","position");--> statement-breakpoint
CREATE INDEX "display_playlist_items_file_id_idx" ON "display_playlist_items" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "display_playlist_schedules_playlist_idx" ON "display_playlist_schedules" USING btree ("playlist_id","position");--> statement-breakpoint
CREATE INDEX "display_playlist_schedules_branch_id_idx" ON "display_playlist_schedules" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "display_playlists_created_by_idx" ON "display_playlists" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "display_playlists_updated_by_idx" ON "display_playlists" USING btree ("updated_by");--> statement-breakpoint
CREATE INDEX "display_plays_branch_idx" ON "display_plays" USING btree ("branch_id","business_date");--> statement-breakpoint
CREATE INDEX "display_plays_playlist_idx" ON "display_plays" USING btree ("playlist_id","business_date");--> statement-breakpoint
CREATE INDEX "display_plays_item_id_idx" ON "display_plays" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "display_plays_terminal_id_idx" ON "display_plays" USING btree ("terminal_id");--> statement-breakpoint
CREATE INDEX "display_plays_file_id_idx" ON "display_plays" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "display_plays_recorded_by_idx" ON "display_plays" USING btree ("recorded_by");--> statement-breakpoint
CREATE TRIGGER "display_plays_append_only" BEFORE UPDATE OR DELETE ON "display_plays" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
