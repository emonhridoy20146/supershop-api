CREATE TYPE "public"."approval_request_status" AS ENUM('pending', 'approved', 'rejected', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."approval_step_action" AS ENUM('approve', 'reject', 'escalate');--> statement-breakpoint
CREATE TYPE "public"."workflow_doc_type" AS ENUM('purchase_order', 'stock_adjustment', 'requisition', 'payment_batch');--> statement-breakpoint
CREATE TABLE "approval_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"doc_type" "workflow_doc_type" NOT NULL,
	"ref_id" uuid NOT NULL,
	"branch_id" uuid NOT NULL,
	"rule_id" uuid NOT NULL,
	"rule_name" text NOT NULL,
	"levels" jsonb NOT NULL,
	"summary" text NOT NULL,
	"amount_paisa" bigint NOT NULL,
	"fingerprint" text NOT NULL,
	"status" "approval_request_status" DEFAULT 'pending' NOT NULL,
	"current_level" integer,
	"level_started_at" timestamp with time zone,
	"escalated" boolean DEFAULT false NOT NULL,
	"requested_by" uuid NOT NULL,
	"excluded_user_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "approval_requests_level_ck" CHECK (("approval_requests"."status" = 'pending') = ("approval_requests"."current_level" is not null) and ("approval_requests"."status" = 'pending') = ("approval_requests"."decided_at" is null))
);
--> statement-breakpoint
CREATE TABLE "approval_rules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"doc_type" "workflow_doc_type" NOT NULL,
	"priority" integer DEFAULT 100 NOT NULL,
	"conditions" jsonb NOT NULL,
	"levels" jsonb NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_rules_priority_ck" CHECK ("approval_rules"."priority" between 0 and 1000),
	CONSTRAINT "approval_rules_levels_ck" CHECK (jsonb_typeof("approval_rules"."levels") = 'array' and jsonb_array_length("approval_rules"."levels") between 1 and 5)
);
--> statement-breakpoint
CREATE TABLE "approval_steps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"level" integer NOT NULL,
	"action" "approval_step_action" NOT NULL,
	"approver_id" uuid,
	"on_behalf_of" uuid,
	"comment" text,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_steps_actor_ck" CHECK (("approval_steps"."action" = 'escalate') = ("approval_steps"."approver_id" is null))
);
--> statement-breakpoint
CREATE TABLE "delegations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"from_user" uuid NOT NULL,
	"to_user" uuid NOT NULL,
	"from_date" date NOT NULL,
	"to_date" date NOT NULL,
	"doc_types" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reason" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	CONSTRAINT "delegations_self_ck" CHECK ("delegations"."from_user" <> "delegations"."to_user"),
	CONSTRAINT "delegations_dates_ck" CHECK ("delegations"."to_date" >= "delegations"."from_date"),
	CONSTRAINT "delegations_cancel_ck" CHECK (("delegations"."cancelled_at" is null) = ("delegations"."cancelled_by" is null))
);
--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_rule_id_approval_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."approval_rules"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "approval_rules" ADD CONSTRAINT "approval_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "approval_steps" ADD CONSTRAINT "approval_steps_request_id_approval_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."approval_requests"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "approval_steps" ADD CONSTRAINT "approval_steps_approver_id_users_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "approval_steps" ADD CONSTRAINT "approval_steps_on_behalf_of_users_id_fk" FOREIGN KEY ("on_behalf_of") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_from_user_users_id_fk" FOREIGN KEY ("from_user") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_to_user_users_id_fk" FOREIGN KEY ("to_user") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE UNIQUE INDEX "approval_requests_pending_uq" ON "approval_requests" USING btree ("doc_type","ref_id") WHERE "approval_requests"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "approval_requests_ref_idx" ON "approval_requests" USING btree ("doc_type","ref_id");--> statement-breakpoint
CREATE INDEX "approval_requests_branch_status_idx" ON "approval_requests" USING btree ("branch_id","status");--> statement-breakpoint
CREATE INDEX "approval_requests_rule_id_idx" ON "approval_requests" USING btree ("rule_id");--> statement-breakpoint
CREATE INDEX "approval_requests_requested_by_idx" ON "approval_requests" USING btree ("requested_by");--> statement-breakpoint
CREATE INDEX "approval_rules_doc_type_idx" ON "approval_rules" USING btree ("doc_type","is_active");--> statement-breakpoint
CREATE INDEX "approval_rules_created_by_idx" ON "approval_rules" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "approval_steps_request_id_idx" ON "approval_steps" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "approval_steps_approver_id_idx" ON "approval_steps" USING btree ("approver_id");--> statement-breakpoint
CREATE INDEX "approval_steps_on_behalf_of_idx" ON "approval_steps" USING btree ("on_behalf_of");--> statement-breakpoint
CREATE INDEX "delegations_from_user_idx" ON "delegations" USING btree ("from_user","from_date");--> statement-breakpoint
CREATE INDEX "delegations_to_user_idx" ON "delegations" USING btree ("to_user","from_date");--> statement-breakpoint
CREATE INDEX "delegations_created_by_idx" ON "delegations" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "delegations_cancelled_by_idx" ON "delegations" USING btree ("cancelled_by");--> statement-breakpoint
CREATE TRIGGER approval_steps_append_only BEFORE UPDATE OR DELETE ON approval_steps FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
