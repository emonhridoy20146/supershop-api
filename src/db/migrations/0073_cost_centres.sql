ALTER TABLE "expenses" ADD COLUMN "cost_centre_id" uuid;--> statement-breakpoint
CREATE INDEX "expenses_cost_centre_id_idx" ON "expenses" USING btree ("cost_centre_id");--> statement-breakpoint
-- FIN-05 (D-141): an expense names an existing cost centre (journal lines already do, 0061).
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_cost_centre_id_fk" FOREIGN KEY ("cost_centre_id") REFERENCES "public"."cost_centres"("id") ON DELETE restrict ON UPDATE restrict;
