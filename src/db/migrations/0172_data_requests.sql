CREATE TYPE "public"."data_request_channel" AS ENUM('counter', 'phone', 'app', 'web', 'email', 'letter');--> statement-breakpoint
CREATE TYPE "public"."data_request_status" AS ENUM('received', 'verified', 'fulfilled', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."data_request_type" AS ENUM('access', 'correction', 'erasure', 'objection');--> statement-breakpoint
CREATE TYPE "public"."identity_check_method" AS ENUM('photo_id_in_person', 'otp_to_registered_mobile', 'signed_in_account', 'signed_letter_with_id');--> statement-breakpoint
ALTER TYPE "public"."document_type" ADD VALUE 'data_request';--> statement-breakpoint
CREATE TABLE "data_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"branch_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"type" "data_request_type" NOT NULL,
	"channel" "data_request_channel" NOT NULL,
	"details" text NOT NULL,
	"status" "data_request_status" DEFAULT 'received' NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"received_by" uuid,
	"verified_by" uuid,
	"verified_at" timestamp with time zone,
	"verify_method" "identity_check_method",
	"verify_note" text,
	"closed_by" uuid,
	"closed_at" timestamp with time zone,
	"response" text,
	"rejected_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_requests_number_uq" UNIQUE("number"),
	CONSTRAINT "data_requests_verified_ck" CHECK (num_nulls("data_requests"."verified_at", "data_requests"."verify_method") in (0, 2)),
	CONSTRAINT "data_requests_closed_ck" CHECK (("data_requests"."status" in ('fulfilled', 'rejected')) = ("data_requests"."closed_at" is not null)
        and ("data_requests"."status" <> 'fulfilled' or ("data_requests"."response" is not null and "data_requests"."verified_at" is not null))
        and ("data_requests"."status" <> 'rejected' or "data_requests"."rejected_reason" is not null))
);
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "anonymised_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "data_requests" ADD CONSTRAINT "data_requests_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "data_requests" ADD CONSTRAINT "data_requests_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "data_requests" ADD CONSTRAINT "data_requests_received_by_users_id_fk" FOREIGN KEY ("received_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "data_requests" ADD CONSTRAINT "data_requests_verified_by_users_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "data_requests" ADD CONSTRAINT "data_requests_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "data_requests_customer_idx" ON "data_requests" USING btree ("customer_id","received_at");--> statement-breakpoint
CREATE INDEX "data_requests_open_idx" ON "data_requests" USING btree ("due_at") WHERE "data_requests"."status" in ('received', 'verified');--> statement-breakpoint
CREATE INDEX "data_requests_branch_id_idx" ON "data_requests" USING btree ("branch_id");--> statement-breakpoint
CREATE INDEX "data_requests_received_by_idx" ON "data_requests" USING btree ("received_by");--> statement-breakpoint
CREATE INDEX "data_requests_verified_by_idx" ON "data_requests" USING btree ("verified_by");--> statement-breakpoint
CREATE INDEX "data_requests_closed_by_idx" ON "data_requests" USING btree ("closed_by");--> statement-breakpoint
CREATE TRIGGER "data_requests_no_delete" BEFORE DELETE ON "data_requests" FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();
