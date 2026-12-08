ALTER TABLE "edi_messages" ADD COLUMN "branch_id" uuid;--> statement-breakpoint
ALTER TABLE "edi_messages" ADD CONSTRAINT "edi_messages_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "edi_messages_branch_idx" ON "edi_messages" USING btree ("branch_id","created_at");