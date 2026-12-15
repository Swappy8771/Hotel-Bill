export const PERMISSIONS = [
  "orders.create", "orders.void", "bills.create", "bills.discount", "bills.refund",
  "menu.manage", "tables.manage", "users.manage", "roles.manage", "settings.manage",
  "reports.view", "approvals.grant", "inventory.manage", "kitchen.update",
  "day.open", "day.close",
] as const;
export type Permission = (typeof PERMISSIONS)[number];
export const ROLES = ["owner", "manager", "cashier", "waiter", "kitchen", "store"] as const;
export type Role = (typeof ROLES)[number];

// Starting matrix for every new tenant. Each tenant can edit its own copy later.
export const DEFAULT_ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  owner: [...PERMISSIONS],
  manager: ["orders.create", "orders.void", "bills.create", "bills.discount", "bills.refund", "menu.manage",
            "tables.manage", "reports.view", "approvals.grant", "inventory.manage", "kitchen.update", "day.open", "day.close"],
  cashier: ["orders.create", "bills.create", "day.open"],
  waiter: ["orders.create"],
  kitchen: ["kitchen.update"],
  store: ["inventory.manage"],
};

// The owner must always be able to manage users and roles, so a tenant can never lock itself out.
export const OWNER_LOCKED: Permission[] = ["users.manage", "roles.manage", "settings.manage"];
