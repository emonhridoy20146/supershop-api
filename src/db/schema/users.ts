import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  createdAt,
  id,
  paisaColumn,
  restrict,
  syncVersion,
  timestamptz,
  updatedAt,
} from "./columns";
import { branches, legalEntities, regions, terminals } from "./org";
import { customers } from "./customers";
import { suppliers } from "./suppliers";
import { investors } from "./investors";

export const userType = pgEnum("user_type", ["staff", "supplier", "customer", "investor"]);
export const sessionClient = pgEnum("session_client", ["web", "desktop", "mobile"]);
export const sessionEndReason = pgEnum("session_end_reason", [
  "logout",
  "signed_out_everywhere",
  "revoked_by_user",
  "revoked_by_admin",
  "password_changed",
  "pin_changed",
  "roles_changed",
  "user_deactivated",
]);
export const otpPurpose = pgEnum("otp_purpose", [
  "customer_login",
  "staff_second_factor",
  "phone_verification",
  /** AUTH-13: the second step of a supplier-portal sign-in. */
  "supplier_login",
  /** FRN-05: the second step of an investor-portal sign-in. */
  "investor_login",
]);

/**
 * One table for all principals (staff, supplier users, customers). A phone or e-mail is unique
 * per type, so a cashier can also shop online as a customer with the same number (D-027).
 * `customer_id` is added with its table in phase 3.
 */
export const users = pgTable(
  "users",
  {
    id: id(),
    type: userType().notNull(),
    name: text().notNull(),
    username: text(),
    phone: text(),
    email: text(),
    passwordHash: text(),
    pinHash: text(),
    /**
     * AUTH-17 (D-255): argon2id of the supervisor card's number (what desktop tills check offline,
     * like the PIN), and its keyed blind index (who swiped; one card per person).
     */
    cardHash: text(),
    cardIndex: text().unique("users_card_index_uq"),
    cardSetAt: timestamptz(),
    mustChangePassword: boolean().notNull().default(false),
    passwordChangedAt: timestamptz(),
    pinChangedAt: timestamptz(),
    failedLogins: integer().notNull().default(0),
    lockedUntil: timestamptz(),
    lastLoginAt: timestamptz(),
    /** OPS-10 (D-231): the authenticator secret, sealed (AES-256-GCM); set while switched on. */
    totpSecretEnc: text(),
    totpEnabledAt: timestamptz(),
    /** The last 30-second step a code was accepted for; an older or equal step is refused. */
    totpLastStep: bigint({ mode: "number" }),
    /** A secret being set up, sealed, until its first code confirms it. */
    totpPendingSecretEnc: text(),
    isActive: boolean().notNull().default(true),
    /** Supplier-portal users belong to one supplier (set only for type `supplier`). */
    supplierId: uuid().references((): AnyPgColumn => suppliers.id, restrict),
    /** AUTH-04: a customer's sign-in belongs to one customer record (set only for `customer`). */
    customerId: uuid().references((): AnyPgColumn => customers.id, restrict),
    /** FRN-05: investor-portal users belong to one investor (set exactly for type `investor`). */
    investorId: uuid().references((): AnyPgColumn => investors.id, restrict),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references((): AnyPgColumn => users.id, restrict),
    updatedBy: uuid().references((): AnyPgColumn => users.id, restrict),
  },
  (t) => [
    unique("users_username_uq").on(t.username),
    unique("users_type_phone_uq").on(t.type, t.phone),
    unique("users_type_email_uq").on(t.type, t.email),
    index("users_created_by_idx").on(t.createdBy),
    index("users_supplier_id_idx").on(t.supplierId),
    check("users_supplier_ck", sql`${t.supplierId} is null or ${t.type} = 'supplier'`),
    index("users_investor_id_idx").on(t.investorId),
    // `::text`: the enum value is new in the same migration transaction.
    check("users_investor_ck", sql`(${t.investorId} is not null) = (${t.type}::text = 'investor')`),
    check("users_customer_ck", sql`(${t.customerId} is not null) = (${t.type} = 'customer')`),
    check("users_totp_ck", sql`(${t.totpSecretEnc} is null) = (${t.totpEnabledAt} is null)`),
    // One retail sign-in per customer (no phone of its own); B2B buyers (D-173) also point at
    // their company's customer record and carry their own phone.
    uniqueIndex("users_customer_uq")
      .on(t.customerId)
      .where(sql`${t.customerId} is not null and ${t.phone} is null`),
    index("users_updated_by_idx").on(t.updatedBy),
    check("users_username_ck", sql`${t.username} ~ '^[a-z0-9][a-z0-9._-]{2,31}$'`),
    check("users_email_lower_ck", sql`${t.email} = lower(${t.email})`),
    check("users_failed_logins_ck", sql`${t.failedLogins} >= 0`),
    check(
      "users_staff_identifier_ck",
      sql`${t.type} <> 'staff' or nullif(btrim(${t.phone}), '') is not null or ${t.username} is not null`,
    ),
  ],
);

export const roles = pgTable(
  "roles",
  {
    id: id(),
    key: text().notNull().unique("roles_key_uq"),
    name: text().notNull(),
    description: text(),
    audience: userType().notNull().default("staff"),
    isSystem: boolean().notNull().default(false),
    isActive: boolean().notNull().default(true),
    /**
     * PRC-06: the largest manual discount this role gives without a manager PIN (share of the
     * line or bill, and optional amount caps). A user with several roles gets the largest.
     */
    maxLineDiscountBp: integer().notNull().default(0),
    maxBillDiscountBp: integer().notNull().default(0),
    maxLineDiscountPaisa: paisaColumn(),
    maxBillDiscountPaisa: paisaColumn(),
    syncVersion: syncVersion(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    createdBy: uuid().references(() => users.id, restrict),
    updatedBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    uniqueIndex("roles_name_lower_uq").on(sql`lower(${t.name})`),
    index("roles_created_by_idx").on(t.createdBy),
    index("roles_updated_by_idx").on(t.updatedBy),
    check("roles_key_ck", sql`${t.key} ~ '^[a-z][a-z0-9_]{1,39}$'`),
    check(
      "roles_discount_limits_ck",
      sql`${t.maxLineDiscountBp} between 0 and 10000 and ${t.maxBillDiscountBp} between 0 and 10000 and ${t.maxLineDiscountPaisa} >= 0 and ${t.maxBillDiscountPaisa} >= 0`,
    ),
  ],
);

/**
 * Every permission string the system has defined (`@supershop/shared` `permissions.ts`), synced by
 * the seed. Gives `role_permissions` a real foreign key, and tells the seed which permissions are
 * new in a release so they can be added to the system roles whose defaults include them.
 */
export const permissions = pgTable(
  "permissions",
  {
    key: text().primaryKey(),
    createdAt: createdAt(),
  },
  (t) => [check("permissions_key_ck", sql`${t.key} ~ '^[a-z][a-z_]*(\\.[a-z][a-z_]*)+$'`)],
);

export const rolePermissions = pgTable(
  "role_permissions",
  {
    roleId: uuid()
      .notNull()
      .references(() => roles.id, restrict),
    permission: text()
      .notNull()
      .references(() => permissions.key, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.roleId, t.permission] }),
    index("role_permissions_permission_idx").on(t.permission),
  ],
);

/**
 * The default permissions the seed has given each system role (D-032, D-090). A default that
 * joins a role's defaults in a later release is granted once; one the owner then removes stays
 * removed, because it is recorded here.
 */
export const roleDefaultGrants = pgTable(
  "role_default_grants",
  {
    roleId: uuid()
      .notNull()
      .references(() => roles.id, restrict),
    permission: text()
      .notNull()
      .references(() => permissions.key, restrict),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.roleId, t.permission] }),
    index("role_default_grants_permission_idx").on(t.permission),
  ],
);

export const userRoles = pgTable(
  "user_roles",
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    roleId: uuid()
      .notNull()
      .references(() => roles.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.roleId] }),
    index("user_roles_role_id_idx").on(t.roleId),
    index("user_roles_created_by_idx").on(t.createdBy),
  ],
);

/** Branches a user may act in. Owners have implicit access to every branch. */
export const userBranches = pgTable(
  "user_branches",
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    branchId: uuid()
      .notNull()
      .references(() => branches.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.branchId] }),
    index("user_branches_branch_id_idx").on(t.branchId),
    index("user_branches_created_by_idx").on(t.createdBy),
  ],
);

/**
 * AUTH-11 (D-147): data scope by region (with its sub-regions) and by legal entity, on top of
 * `user_branches`; resolved to branches when the user's access is loaded.
 */
export const userRegions = pgTable(
  "user_regions",
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    regionId: uuid()
      .notNull()
      .references(() => regions.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.regionId] }),
    index("user_regions_region_id_idx").on(t.regionId),
    index("user_regions_created_by_idx").on(t.createdBy),
  ],
);

export const userLegalEntities = pgTable(
  "user_legal_entities",
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    legalEntityId: uuid()
      .notNull()
      .references(() => legalEntities.id, restrict),
    createdAt: createdAt(),
    createdBy: uuid().references(() => users.id, restrict),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.legalEntityId] }),
    index("user_legal_entities_legal_entity_id_idx").on(t.legalEntityId),
    index("user_legal_entities_created_by_idx").on(t.createdBy),
  ],
);

/** Opaque server-side sessions; only the SHA-256 of the token is stored (docs/06-security.md §2). */
export const sessions = pgTable(
  "sessions",
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    tokenHash: text().notNull().unique("sessions_token_hash_uq"),
    client: sessionClient().notNull(),
    terminalId: uuid().references(() => terminals.id, restrict),
    ip: text(),
    userAgent: text(),
    lastSeenAt: timestamptz().notNull().defaultNow(),
    idleTimeoutMinutes: integer().notNull(),
    expiresAt: timestamptz().notNull(),
    revokedAt: timestamptz(),
    revokedReason: sessionEndReason(),
    /**
     * OPS-08 (D-184): the live "view as user" of this session, if any (no FK: `impersonations`
     * refers back to the session). Requests then act as the impersonated user, read-only.
     */
    impersonationId: uuid(),
    /** OPS-10 (D-231): the session may only set up the authenticator (a role requires it). */
    totpEnrolmentRequired: boolean().notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    index("sessions_user_id_idx").on(t.userId),
    index("sessions_terminal_id_idx").on(t.terminalId),
    check("sessions_idle_timeout_ck", sql`${t.idleTimeoutMinutes} > 0`),
    check("sessions_revoked_ck", sql`(${t.revokedAt} is null) = (${t.revokedReason} is null)`),
  ],
);

export const otpCodes = pgTable(
  "otp_codes",
  {
    id: id(),
    phone: text().notNull(),
    purpose: otpPurpose().notNull(),
    codeHash: text().notNull(),
    expiresAt: timestamptz().notNull(),
    attempts: integer().notNull().default(0),
    consumedAt: timestamptz(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("otp_codes_active_uq")
      .on(t.phone, t.purpose)
      .where(sql`${t.consumedAt} is null`),
    check("otp_codes_attempts_ck", sql`${t.attempts} >= 0`),
  ],
);

/** Devices remembered after a second factor ("remember this device for 30 days"). */
/** OPS-10 (D-231): one-time recovery codes, stored as HMACs; replaced as a set. */
export const recoveryCodes = pgTable(
  "recovery_codes",
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    codeHash: text().notNull(),
    usedAt: timestamptz(),
    createdAt: createdAt(),
  },
  (t) => [unique("recovery_codes_user_id_code_hash_uq").on(t.userId, t.codeHash)],
);

/**
 * OPS-10 (D-231): the pending second step of a sign-in whose password was right, for the
 * authenticator (no SMS is sent until asked). The token is stored as an HMAC.
 */
export const loginChallenges = pgTable(
  "login_challenges",
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    tokenHash: text().notNull().unique("login_challenges_token_hash_uq"),
    expiresAt: timestamptz().notNull(),
    attempts: integer().notNull().default(0),
    consumedAt: timestamptz(),
    createdAt: createdAt(),
  },
  (t) => [
    index("login_challenges_user_id_idx").on(t.userId),
    check("login_challenges_attempts_ck", sql`${t.attempts} >= 0`),
  ],
);

export const trustedDevices = pgTable(
  "trusted_devices",
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, restrict),
    deviceHash: text().notNull(),
    expiresAt: timestamptz().notNull(),
    lastUsedAt: timestamptz(),
    createdAt: createdAt(),
  },
  (t) => [unique("trusted_devices_user_id_device_hash_uq").on(t.userId, t.deviceHash)],
);
