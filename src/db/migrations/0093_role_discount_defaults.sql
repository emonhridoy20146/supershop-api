-- D-159 (Q-PR4, Q-P3a): one-time default discount limits for system roles that still have none.
-- New databases get them when the roles are created (syncSystemRoles); edits made later stay.
UPDATE "roles" SET "max_line_discount_bp" = 500, "max_bill_discount_bp" = 200, "updated_at" = now()
  WHERE "key" = 'cashier' AND "is_system" AND "max_line_discount_bp" = 0 AND "max_bill_discount_bp" = 0
    AND "max_line_discount_paisa" IS NULL AND "max_bill_discount_paisa" IS NULL;--> statement-breakpoint
UPDATE "roles" SET "max_line_discount_bp" = 1000, "max_bill_discount_bp" = 500, "updated_at" = now()
  WHERE "key" = 'supervisor' AND "is_system" AND "max_line_discount_bp" = 0 AND "max_bill_discount_bp" = 0
    AND "max_line_discount_paisa" IS NULL AND "max_bill_discount_paisa" IS NULL;--> statement-breakpoint
UPDATE "roles" SET "max_line_discount_bp" = 2000, "max_bill_discount_bp" = 1000, "updated_at" = now()
  WHERE "key" IN ('manager', 'area_manager') AND "is_system" AND "max_line_discount_bp" = 0 AND "max_bill_discount_bp" = 0
    AND "max_line_discount_paisa" IS NULL AND "max_bill_discount_paisa" IS NULL;--> statement-breakpoint
UPDATE "roles" SET "max_line_discount_bp" = 10000, "max_bill_discount_bp" = 10000, "updated_at" = now()
  WHERE "key" = 'owner' AND "is_system" AND "max_line_discount_bp" = 0 AND "max_bill_discount_bp" = 0
    AND "max_line_discount_paisa" IS NULL AND "max_bill_discount_paisa" IS NULL;
