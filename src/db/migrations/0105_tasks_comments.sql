CREATE TYPE "public"."doc_ref_type" AS ENUM('purchase_order', 'goods_receipt', 'purchase_return', 'requisition', 'rfq', 'supplier_claim', 'debit_note', 'adjustment', 'transfer', 'stock_count', 'destruction', 'repack', 'production_order', 'pick_list', 'shipment', 'sale', 'sale_return', 'online_order', 'supplier_payment', 'payment_batch', 'expense', 'journal_entry', 'consignment_settlement', 'payroll_run', 'customer', 'supplier', 'product', 'task');--> statement-breakpoint
CREATE TYPE "public"."task_priority" AS ENUM('low', 'normal', 'high', 'urgent');--> statement-breakpoint
CREATE TYPE "public"."task_recurrence" AS ENUM('daily', 'weekly', 'monthly');--> statement-breakpoint
CREATE TYPE "public"."task_source" AS ENUM('manual', 'template', 'price_change', 'expiry_pull');--> statement-breakpoint
CREATE TYPE "public"."task_status" AS ENUM('open', 'in_progress', 'done', 'cancelled');--> statement-breakpoint
CREATE TABLE "comments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ref_type" "doc_ref_type" NOT NULL,
	"ref_id" uuid NOT NULL,
	"branch_id" uuid,
	"author_id" uuid NOT NULL,
	"body" text NOT NULL,
	"mentions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"file_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	CONSTRAINT "comments_removed_ck" CHECK (("comments"."removed_at" is null) = ("comments"."removed_by" is null))
);
--> statement-breakpoint
CREATE TABLE "task_templates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"priority" "task_priority" DEFAULT 'normal' NOT NULL,
	"checklist" jsonb NOT NULL,
	"recurrence" "task_recurrence" NOT NULL,
	"weekday" integer,
	"month_day" integer,
	"due_time" text NOT NULL,
	"branch_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"assigned_to_role_id" uuid,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_templates_recurrence_ck" CHECK (("task_templates"."recurrence" = 'weekly') = ("task_templates"."weekday" is not null) and ("task_templates"."recurrence" = 'monthly') = ("task_templates"."month_day" is not null) and ("task_templates"."weekday" is null or "task_templates"."weekday" between 0 and 6) and ("task_templates"."month_day" is null or "task_templates"."month_day" between 1 and 28)),
	CONSTRAINT "task_templates_due_time_ck" CHECK ("task_templates"."due_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"branch_id" uuid NOT NULL,
	"source" "task_source" DEFAULT 'manual' NOT NULL,
	"source_key" text,
	"template_id" uuid,
	"title" text NOT NULL,
	"description" text,
	"priority" "task_priority" DEFAULT 'normal' NOT NULL,
	"status" "task_status" DEFAULT 'open' NOT NULL,
	"due_at" timestamp with time zone,
	"assigned_to_user_id" uuid,
	"assigned_to_role_id" uuid,
	"ref_type" "doc_ref_type",
	"ref_id" uuid,
	"checklist" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"completed_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	CONSTRAINT "tasks_assignee_ck" CHECK (not ("tasks"."assigned_to_user_id" is not null and "tasks"."assigned_to_role_id" is not null)),
	CONSTRAINT "tasks_ref_ck" CHECK (("tasks"."ref_type" is null) = ("tasks"."ref_id" is null)),
	CONSTRAINT "tasks_state_ck" CHECK (("tasks"."status" = 'done') = ("tasks"."completed_at" is not null) and ("tasks"."status" = 'cancelled') = ("tasks"."cancelled_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_removed_by_users_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "task_templates" ADD CONSTRAINT "task_templates_assigned_to_role_id_roles_id_fk" FOREIGN KEY ("assigned_to_role_id") REFERENCES "public"."roles"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "task_templates" ADD CONSTRAINT "task_templates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_template_id_task_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."task_templates"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_assigned_to_user_id_users_id_fk" FOREIGN KEY ("assigned_to_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_assigned_to_role_id_roles_id_fk" FOREIGN KEY ("assigned_to_role_id") REFERENCES "public"."roles"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_completed_by_users_id_fk" FOREIGN KEY ("completed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "comments_ref_idx" ON "comments" USING btree ("ref_type","ref_id","created_at");--> statement-breakpoint
CREATE INDEX "comments_branch_id_idx" ON "comments" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "comments_author_id_idx" ON "comments" USING btree ("author_id");--> statement-breakpoint
CREATE INDEX "comments_removed_by_idx" ON "comments" USING btree ("removed_by");--> statement-breakpoint
CREATE INDEX "task_templates_role_idx" ON "task_templates" USING btree ("assigned_to_role_id");--> statement-breakpoint
CREATE INDEX "task_templates_created_by_idx" ON "task_templates" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_source_key_uq" ON "tasks" USING btree ("branch_id","source_key") WHERE "tasks"."source_key" is not null;--> statement-breakpoint
CREATE INDEX "tasks_branch_status_due_idx" ON "tasks" USING btree ("branch_id","status","due_at");--> statement-breakpoint
CREATE INDEX "tasks_assigned_user_idx" ON "tasks" USING btree ("assigned_to_user_id");--> statement-breakpoint
CREATE INDEX "tasks_assigned_role_idx" ON "tasks" USING btree ("assigned_to_role_id");--> statement-breakpoint
CREATE INDEX "tasks_template_id_idx" ON "tasks" USING btree ("template_id");--> statement-breakpoint
CREATE INDEX "tasks_ref_idx" ON "tasks" USING btree ("ref_type","ref_id");--> statement-breakpoint
CREATE INDEX "tasks_created_by_idx" ON "tasks" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "tasks_completed_by_idx" ON "tasks" USING btree ("completed_by");--> statement-breakpoint
CREATE INDEX "tasks_cancelled_by_idx" ON "tasks" USING btree ("cancelled_by");