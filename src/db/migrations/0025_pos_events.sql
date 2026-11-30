CREATE TYPE "public"."pos_event_type" AS ENUM('bill_cancelled', 'line_removed');--> statement-breakpoint
CREATE TABLE "pos_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"terminal_id" uuid,
	"shift_id" uuid,
	"cashier_id" uuid NOT NULL,
	"type" "pos_event_type" NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"business_date" date NOT NULL,
	"cart_id" uuid NOT NULL,
	"lines" jsonb NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"reason" text NOT NULL,
	"approval_id" uuid,
	CONSTRAINT "pos_events_amount_ck" CHECK ("pos_events"."amount_paisa" >= 0)
);
--> statement-breakpoint
ALTER TABLE "pos_events" ADD CONSTRAINT "pos_events_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pos_events" ADD CONSTRAINT "pos_events_terminal_id_terminals_id_fk" FOREIGN KEY ("terminal_id") REFERENCES "public"."terminals"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pos_events" ADD CONSTRAINT "pos_events_shift_id_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."shifts"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pos_events" ADD CONSTRAINT "pos_events_cashier_id_users_id_fk" FOREIGN KEY ("cashier_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "pos_events" ADD CONSTRAINT "pos_events_approval_id_overrides_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."overrides"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "pos_events_branch_idx" ON "pos_events" USING btree ("branch_id","occurred_at");--> statement-breakpoint
CREATE INDEX "pos_events_cashier_idx" ON "pos_events" USING btree ("cashier_id","occurred_at");--> statement-breakpoint
CREATE INDEX "pos_events_shift_id_idx" ON "pos_events" USING btree ("shift_id");--> statement-breakpoint
CREATE INDEX "pos_events_terminal_id_idx" ON "pos_events" USING btree ("terminal_id");--> statement-breakpoint
CREATE INDEX "pos_events_approval_id_idx" ON "pos_events" USING btree ("approval_id");--> statement-breakpoint
CREATE INDEX "pos_events_cart_idx" ON "pos_events" USING btree ("cart_id");--> statement-breakpoint
-- Counter activity is a history: append-only (SS001), TRUNCATE included.
CREATE TRIGGER pos_events_append_only BEFORE UPDATE OR DELETE ON pos_events
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
--> statement-breakpoint
CREATE TRIGGER pos_events_no_truncate BEFORE TRUNCATE ON pos_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();
