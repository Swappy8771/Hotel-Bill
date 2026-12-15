# Product Requirements Document: Hotel & Restaurant Billing SaaS

| | |
|---|---|
| **Product** | Multi-tenant Hotel / Restaurant Menu & Billing Software |
| **Market** | India (GST compliant) |
| **Status** | Draft v1.0 |
| **Audience** | Engineering, QA, Design |

---

## 1. Vision and Goals

Build **one** billing platform that many hotels and restaurants use at the same time, each with its own data, menu, taxes and branding.

**Core principle: one codebase, one deployment, many tenants.**
A bug fixed or a feature shipped once reaches every hotel immediately. We never keep a separate copy of the code for a customer.

### Goals
- G1. Fast table-wise billing (open table, KOT, bill, settle) with GST handled correctly.
- G2. Strong tenant isolation: no hotel can ever see another hotel's data.
- G3. Per-tenant configuration (taxes, charges, features, branding) without code changes.
- G4. A Super Admin panel to onboard, support and monitor all tenants from one place.
- G5. Fix once, apply to all: single release pipeline, feature flags, backward-compatible migrations.

### Non-goals (v1)
- Full accounting or payroll.
- Native mobile apps (v1 is responsive web / PWA).
- Multi-country tax (India GST only in v1).

---

## 2. Users and Roles

### Platform level (our team)
| Role | Access |
|---|---|
| Super Admin | Everything: tenants, plans, flags, releases, audit |
| Support Agent | View tenant data (read-only by default), impersonate with audit log |
| Billing/Finance | Subscriptions and invoices for tenants |

### Tenant level (the hotel)
| Role | Access |
|---|---|
| Owner | Full control of own tenant, reports, settings |
| Manager | Menu, discounts, cancellations (PIN), reports, staff |
| Cashier | Bill, settle, print |
| Captain / Waiter | Open table, take orders, send KOT |
| Kitchen | View and update KOT status |
| Inventory/Store | Stock, purchases |

Permissions are role-based (RBAC) and the permission list is configurable per tenant.

---

## 3. Multi-Tenancy Architecture (key section)

### 3.1 Tenant model
- **Tenant** = one hotel or restaurant business (can have many **outlets/branches**, each with restaurants, bars, room service).
- Hierarchy: `Tenant > Outlet > Section > Table`.

### 3.2 Data isolation strategy
**Decision: shared database, shared schema, `tenant_id` on every table** (row-level isolation).

| Option | Pro | Con | Decision |
|---|---|---|---|
| Shared schema + `tenant_id` | One migration, cheapest, easiest to fix once | Needs strict isolation discipline | **Chosen for v1** |
| Schema per tenant | Better isolation | Migrations run N times | No |
| DB per tenant | Strongest isolation | Costly, slow rollout of fixes | Only for large enterprise plan later |

Isolation rules (non-negotiable):
1. Every table has `tenant_id NOT NULL` and an index starting with it.
2. Enforce with **PostgreSQL Row Level Security (RLS)** so even a buggy query cannot leak data.
3. Tenant is resolved from the logged-in user's token or subdomain (`grandhotel.app.com`), **never** from a request parameter the client can change.
4. A shared data-access layer injects `tenant_id` automatically; raw queries without it fail code review and automated tests.
5. Files, cache keys, search indexes and queues are all namespaced by `tenant_id`.
6. Automated cross-tenant leak tests run in CI on every build.

### 3.3 "Fix once, applies to all" mechanisms
| Need | How |
|---|---|
| Bug fix reaches everyone | Single codebase and deployment. Deploy once, all tenants updated |
| Tenant differences | **Configuration in the database**, not code branches (tax rules, service charge, bill format, features) |
| Gradual rollout and instant rollback | **Feature flags** per tenant, plan or percentage |
| Safe database changes | One migration set, backward-compatible (expand, migrate, contract). No downtime |
| Customisation requests | Must be a configurable option usable by all tenants, or a flag. No customer-specific code |
| Find issues fast | Central logging, error tracking and metrics tagged with `tenant_id` |
| Verify a fix | Automated regression tests plus a staging environment with seeded multi-tenant data |

**Rule: no `if (tenant == "XYZ Hotel")` anywhere in the code.** Differences live in config.

### 3.4 Tenant configuration (examples)
- GST registration, GSTIN, state, composition scheme yes or no.
- Tax groups per item (5%, 18%, VAT for liquor).
- Service charge percent and whether it is on by default.
- Bill template, logo, footer, invoice numbering series.
- Enabled modules (rooms, inventory, delivery apps).
- Payment modes, rounding rules, currency format.
- Language and timezone.

### 3.5 Subscription plans
Plans (Basic, Pro, Enterprise) switch modules, outlet and user limits and support level through flags. No separate builds.

---

## 4. Functional Modules

### M1. Authentication and Access
- Email/phone login with OTP or password, optional 2FA.
- RBAC, manager-PIN for sensitive actions (void, discount, refund).
- Session and device management, tenant-scoped tokens.

### M2. Tenant and Outlet Management
- Tenant profile, outlets, business hours, contact and GST details.
- Staff management and role assignment.

### M3. Menu Management
- Categories, items, variants (half/full), veg/non-veg, images.
- **Add-ons / modifiers** (extra cheese, sides): groups with min/max selection and price.
- Combos, time-based menus (breakfast, lunch, dinner), outlet-specific pricing.
- Item availability toggle (out of stock), tax group per item, kitchen section mapping.
- Bulk import and export (Excel/CSV).

### M4. Table Management
- Sections and tables (number, capacity, status).
- Status: Vacant, Running, Bill Printed, Reserved, Cleaning.
- Floor-plan view with live status.
- Transfer table, merge tables, split table.
- Reservations (basic).

### M5. Order and KOT
- Order types: Dine-in, Takeaway, Delivery, Room Service.
- Add items with modifiers and notes, send to kitchen.
- Auto-split KOT by kitchen section (kitchen, bar, dessert).
- KOT print and Kitchen Display Screen (KDS) with status: New, Preparing, Ready, Served.
- Cancel and void with reason, role check, audit trail.
- Offline-tolerant ordering (queue and sync). **MVP**, see A1 in Section 13A.

### M6. Billing and Payments
- Bill generation from the running order.
- Discounts (percent, flat, coupon), service charge, packaging and delivery charges.
- GST engine: CGST/SGST/IGST, tax inclusive or exclusive pricing, round-off.
- Alcohol handled separately (VAT, outside GST).
- Split bill (by item or by person), merge bills.
- Payments: cash, card, UPI, wallet, split payment, part payment, credit/house account.
- Tips (voluntary, not taxed).
- Sequential invoice numbering per tenant, outlet and financial year.
- Reprint with "duplicate" marking, credit note for refunds.
- E-invoice (IRN) integration if the tenant crosses the turnover threshold.
- Print: 58/80 mm thermal, A4, PDF, WhatsApp/SMS/email bill.

### M7. Room and Hotel Integration (module, switchable per tenant)
- Post a restaurant bill to a room folio.
- Room service orders linked to room number.
- Basic PMS: room master, check-in/check-out, tariff, room GST slabs by tariff.
- Combined final folio (room and restaurant) at checkout.

### M8. Inventory and Recipes (module)
- Raw materials, units, suppliers, purchases, stock in and out.
- Recipe per dish: stock auto-deducts when sold.
- Low-stock alerts, wastage, stock audit, item-wise costing.

### M9. Customers and CRM (module)
- Customer records (phone based), visit history.
- Loyalty points, coupons, feedback.

### M10. Reports and Dashboard
- Day-end (Z) report, sales by item, category, section, waiter, payment mode.
- GST report (HSN/SAC, tax rate-wise, GSTR-1/3B export).
- Cancellations and discounts report, table turnover, peak hours.
- Export to Excel and PDF. All reports filtered by outlet and date range.

### M11. Integrations
- Zomato/Swiggy order import (via aggregator APIs or partner).
- Payment gateway and UPI QR.
- Accounting export (Tally).
- SMS/WhatsApp/email provider.
- Webhooks and a public REST API (tenant API keys).

### M12. QR Menu and Self-Order (module)
- Table QR opens the tenant's menu, the guest orders and pays, and the order lands on the POS.

### M13. Notifications
- Email, SMS, WhatsApp, in-app (low stock, day-end summary, subscription expiry).

---

## 5. Super Admin Panel (platform level)

Separate application and URL (`admin.app.com`), separate login, mandatory 2FA, IP allow-list optional.

### 5.1 Tenant management
- Create, edit, suspend, reactivate and delete (soft delete, with retention) tenants.
- **Onboarding wizard**: business details, GSTIN, outlets, owner account, default menu and tax template. A new hotel is live in minutes with no developer involved.
- View tenant usage: outlets, users, orders per day, last active.
- Clone configuration from a template tenant.

### 5.2 Plans, subscription and billing
- Plan builder (price, limits, modules included).
- Subscription status, trial, renewal, invoices, payment history, dunning.
- Manual overrides (extend trial, apply discount).

### 5.3 Feature flags and configuration
- Toggle modules and features per tenant, plan, or percentage.
- Global config: default tax slabs, GST rate table (update once, applies to all tenants).
- Maintenance banner and announcements to all tenants.

### 5.4 Support and operations
- Global search across tenants, users and bills.
- **Impersonate tenant user** (time-limited, reason required, fully audit-logged).
- Ticket list or link to the support tool, tenant health score.
- Data tools: export tenant data, restore deleted bill, re-send invoice.

### 5.5 Monitoring and release
- System health, error rate, queue lag and slow queries, filterable by tenant.
- Release notes and version display, flag-based staged rollout controls.
- Background job monitor (print queue, sync, reports).

### 5.6 Security and audit
- Audit log: who did what, on which tenant, when (immutable).
- Platform staff role management.
- Tenant data access logs.

---

## 5A. Hotel (Tenant) Admin Panel

Two separate admin panels exist. They share the same backend and codebase but have different users, URLs and permissions.

| | **Super Admin Panel** (Section 5) | **Hotel Admin Panel** (this section) |
|---|---|---|
| Used by | Our company staff | Hotel owner and manager |
| URL | `admin.app.com` | `<hotel>.app.com/admin` |
| Scope | All tenants | Only their own tenant (RLS enforced) |
| Purpose | Run the platform | Run the hotel's business and setup |

The hotel admin panel is what lets a hotel configure itself without calling us. Every setting here is stored as tenant configuration (Section 3.4), which is what keeps the code common to all hotels.

### 5A.1 Dashboard
- Today's sales, orders, running tables, average bill value, top items.
- Outlet switcher for owners with several outlets.
- Alerts: low stock, pending settlements, subscription expiry.

### 5A.2 Business and Outlet Setup
- Business profile: name, logo, address, GSTIN, FSSAI number, contact.
- Outlets and branches, business hours, timezone.
- Outlet types: restaurant, bar, room service, banquet, takeaway counter.

### 5A.3 Menu Management
- Categories, items, variants, add-on groups, combos, images.
- Prices per outlet, time-based menus, availability toggle.
- Tax group per item, kitchen section mapping.
- Bulk import and export (Excel/CSV).

### 5A.4 Table and Floor Setup
- Sections (AC, Garden, Rooftop, Bar) and tables with capacity.
- Floor plan editor (drag and drop layout).
- QR code generation per table.

### 5A.5 Tax and Charges Settings
- Tax groups (5%, 18%, liquor VAT) chosen from the platform's GST rate table.
- Service charge, packaging charge, delivery charge, round-off rule.
- Tax inclusive or exclusive pricing.
- Composition scheme toggle.
- The hotel cannot edit the rate table itself; only the Super Admin can.

### 5A.6 Users, Roles and Permissions
- Add staff, assign roles, reset passwords, deactivate users.
- Custom roles with a permission matrix (who can void, discount, refund, view reports).
- Manager PIN setup.
- Staff login history and activity log.

### 5A.7 Billing Configuration
- Bill template: logo, header and footer text, paper size (58/80 mm, A4).
- Invoice number series per outlet.
- Discount rules and coupons, with approval limits.
- Payment modes enabled (cash, card, UPI, wallet, credit).
- Printer setup: bill printer, KOT printers per kitchen section.

### 5A.8 Operations Control
- Live view of all tables and open orders.
- Cancel or void approval queue.
- Day open and day close (shift management, cash drawer count).
- Reprint and credit note, with reason and audit trail.

### 5A.9 Inventory and Purchase (if module enabled)
- Raw materials, suppliers, purchase orders, stock adjustments.
- Recipes and wastage, stock reports.

### 5A.10 Reports
- Sales, item-wise, category-wise, waiter-wise, payment-mode, GST reports, discount and cancellation reports.
- Schedule daily or weekly reports by email or WhatsApp.
- Export to Excel and PDF.

### 5A.11 Customers and Marketing (if module enabled)
- Customer list, loyalty points, coupons, feedback.

### 5A.12 Integrations and Account
- Connect Zomato/Swiggy, payment gateway, accounting export, SMS/WhatsApp.
- API keys and webhooks.
- View the current plan, enabled modules, invoices and usage; upgrade request.
- Request support, and see announcements and release notes.

### 5A.13 Rules for this panel
- Modules not in the hotel's plan are hidden or shown as locked (driven by feature flags).
- Every change in settings, menu prices and permissions is written to the audit log.
- Support staff can open this panel as the hotel only through impersonation (Section 5.4).

---

## 6. Compliance Requirements (India)

- GST invoice mandatory fields: GSTIN, invoice number and date, HSN/SAC, tax split, place of supply.
- Rates are **data, not code**: a GST rate table editable by Super Admin with effective-from dates, so a rate change is a single update for all tenants.
- Invoice numbers are sequential, never reused. Deleting a bill is not allowed; only cancel or credit note.
- Data retention at least 6 years for invoices.
- Compliance with the DPDP Act: consent, purpose limits, deletion on request (customer data).
- Sensible handling of card data: never store card numbers, use the gateway.

---

## 7. Non-Functional Requirements

| Area | Requirement |
|---|---|
| Performance | Add item or KOT under 300 ms (p95); bill generation under 1 s |
| Availability | 99.9% uptime, rolling deploys with no downtime |
| Scalability | Start at 500 tenants and 5,000 concurrent users; horizontal scaling |
| Security | TLS, encryption at rest, OWASP Top 10, secrets manager, pen test before launch |
| Isolation | RLS and automated leak tests (see 3.2) |
| Backup | Daily full, point-in-time recovery, restore tested quarterly; per-tenant restore capability |
| Offline | Local print and order queue on connection loss (MVP, see A1) |
| Observability | Logs, metrics and traces tagged with `tenant_id` and `outlet_id` |
| Usability | Works on tablets and low-end Android; POS usable in 3 taps for common actions |
| Localisation | English, Hindi, Marathi (extensible), INR formatting |
| Auditability | Every money-related action is logged and not editable |

---

## 8. Suggested Tech Stack (adjust to team skills)

| Layer | Suggestion |
|---|---|
| Frontend | React or Next.js, PWA, Tailwind |
| Backend | Node.js (NestJS) or Python (Django/FastAPI), REST + WebSocket |
| Database | PostgreSQL with RLS |
| Cache and queue | Redis, BullMQ or Celery |
| Realtime | WebSocket (table status, KDS) |
| Printing | ESC/POS via print agent or browser print |
| Storage | S3-compatible (tenant-prefixed) |
| Infra | Docker, CI/CD, managed Postgres, CDN |
| Monitoring | Sentry, Prometheus/Grafana, centralized logs |

---

## 9. Data Model (core entities, all with `tenant_id`)

`tenants`, `outlets`, `users`, `roles`, `permissions`, `sections`, `tables`, `categories`, `items`, `item_variants`, `addon_groups`, `addons`, `tax_groups`, `tax_rates`, `orders`, `order_items`, `order_item_addons`, `kots`, `bills`, `bill_taxes`, `payments`, `customers`, `rooms`, `folios`, `stock_items`, `recipes`, `purchases`, `audit_logs`, `feature_flags`, `subscriptions`

Platform-only tables (no `tenant_id`): `plans`, `platform_users`, `gst_rate_table`, `global_flags`.

---

## 10. Release and Support Process ("Fix once")

1. Bug reported by tenant leads to a ticket tagged with `tenant_id` and logs.
2. Reproduce with that tenant's config in staging (seeded copy, personal data masked).
3. Fix in the **single** codebase, add a regression test.
4. CI: unit, integration, tenant-isolation and migration tests.
5. Deploy: canary (few tenants via flag) then all tenants. One-click rollback.
6. Super Admin panel shows version and rollout status; announcement sent if needed.
7. Config-only problems are fixed from the admin panel with no deploy.

---

## 11. Roadmap

| Phase | Scope | Rough time |
|---|---|---|
| **0. Foundations** | Auth, tenancy (RLS), RBAC, Super Admin skeleton, CI/CD, audit log | 4 to 5 weeks |
| **1. MVP** | Menu with add-ons, tables, order and KOT, billing with GST, payments, thermal print, basic reports, tenant onboarding | 8 to 10 weeks |
| **2. Operations** | Inventory and recipes, KDS, discounts, split/merge, advanced reports, plans and subscription billing | 6 to 8 weeks |
| **3. Hotel** | Room folio posting, PMS basics, room GST slabs | 6 weeks |
| **4. Growth** | QR menu, Zomato/Swiggy, CRM and loyalty, Tally export, e-invoice | 8+ weeks |

Offline mode, the printing agent, data migration tool, per-tenant restore and the pilot programme (Section 13A) move into Phases 0 and 1. This adds roughly 4 to 6 weeks to the MVP estimate.

Estimates assume a team of about 4 to 6 engineers and need validation.

---

## 12. Success Metrics

- Time to onboard a new tenant is under 30 minutes without engineering.
- Median time from bug report to fix live for all tenants is under 2 days.
- Zero cross-tenant data leaks.
- Bill creation success rate above 99.9%.
- Weekly active tenants, orders per tenant, and 90-day retention.

---

## 13. Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Data leak between tenants | RLS, automated leak tests, security review |
| One tenant overloads the system ("noisy neighbour") | Rate limits and quotas per tenant, queue isolation |
| Pressure to customise per customer | Config and flags only; product owner approval for any exception |
| GST rule changes | Rates in a data table with effective dates |
| Poor internet at restaurants | Offline queue, print agent, lightweight UI |
| Migration breaks all tenants at once | Backward-compatible migrations, staging with multi-tenant data, canary rollout |

---

## 13A. Additional Requirements (Gap Analysis)

Priority tags: **MVP** = needed for launch, **P2** = phase 2, **P3** = later, **DECIDE** = needs a decision before building.

### A. Critical decisions and platform needs
| # | Requirement | Priority |
|---|---|---|
| A1 | **Offline mode**: the POS must keep taking orders and printing KOT/bills when internet drops, then sync when it returns (local queue plus conflict handling). Promoted from "stretch" to MVP | MVP |
| A2 | **Printing architecture**: a decision on how silent thermal printing works (local print agent, Android app, or browser extension). Must support network and USB ESC/POS printers, KOT routing per kitchen section, and retry on failure | DECIDE / MVP |
| A3 | **Supported hardware list**: tablets, POS terminals, printers, cash drawers, barcode scanners, card machines | DECIDE |
| A4 | **Pricing and business model**: per outlet, per user or per bill; trial length; add-on pricing. Drives subscription billing design | DECIDE |
| A5 | **Liquor module**: state-wise VAT/excise rules, bar licence details, peg and bottle sales, separate bill series | DECIDE / P2 |

### B. Business features not yet covered
| # | Requirement | Priority |
|---|---|---|
| B1 | **Banquets and events**: advance booking, packages, per-plate pricing, advance and part payments, event invoice | P3 |
| B2 | **Staff management**: attendance, shifts, tip pooling, incentives | P3 |
| B3 | **Purchase and vendor management**: purchase orders, GRN (goods received note), vendor ledger and payments | P2 |
| B4 | **Accounting basics**: day book, expenses, petty cash, bank reconciliation (beyond Tally export) | P3 |
| B5 | **Multi-outlet inventory**: central kitchen, stock transfer between outlets | P2 |
| B6 | **Table-side features**: waiter call button, table-side payment, customer-facing display | P3 |
| B7 | **Hotel operations**: housekeeping, room availability calendar, channel manager (Booking.com, MakeMyTrip), online booking engine | P3 |
| B8 | **Owner mobile app**: sales summary, alerts and approvals on phone (PWA first, native later) | P2 |

### C. Platform and engineering
| # | Requirement | Priority |
|---|---|---|
| C1 | **Data migration tool**: import menu, customers, stock from Excel and from common competitor exports; validation and preview before commit | MVP |
| C2 | **Tenant data export and exit policy**: full export on request, retention period after cancellation, then verified deletion | MVP |
| C3 | **Per-tenant backup and restore**: restore a single tenant's data to a point in time without affecting others (logical export per tenant plus full-DB PITR) | MVP |
| C4 | **Fair usage and rate limits**: per-tenant API, report and print-queue quotas to stop one tenant slowing others | MVP |
| C5 | **Test strategy**: unit, integration, tenant-leak, migration, load test at dinner-rush peaks, device and printer testing, and UAT with a pilot hotel | MVP |
| C6 | **Environments and DevOps**: dev, staging, production; secrets management; disaster recovery plan with RPO/RTO targets; cost-per-tenant tracking | MVP |
| C7 | **API versioning and deprecation policy**: versioned public API so integrations are not broken by a release; changelog and notice period | P2 |
| C8 | **Idempotent operations**: bill creation, payment and sync endpoints must be safe to retry (no duplicate bills on a flaky network) | MVP |

### D. Product, customer and go-to-market
| # | Requirement | Priority |
|---|---|---|
| D1 | **Customer onboarding and training**: setup checklist, demo data, in-app tours, help articles and videos | MVP |
| D2 | **Support model**: ticketing, in-app chat, support hours (including evenings and weekends), SLAs by plan | MVP |
| D3 | **Marketing website**: sign-up, pricing page, free trial, demo booking | MVP |
| D4 | **Legal documents**: terms of service, privacy policy, data processing agreement, SLA | MVP |
| D5 | **Internal business analytics**: trial conversion, churn, feature usage per tenant, revenue (MRR) | P2 |
| D6 | **Pilot programme**: 2 to 3 real hotels using a beta before general launch, with a feedback loop | MVP |

### E. Compliance checks
| # | Requirement | Priority |
|---|---|---|
| E1 | **FSSAI licence number** printed on bills (mandatory for restaurants) | MVP |
| E2 | **E-invoicing**: threshold check per tenant and automatic enablement when applicable | P2 |
| E3 | **Room and restaurant GST interaction**: rules when a hotel's room tariff changes the restaurant rate (see Section 6); tested with real examples reviewed by a CA | MVP (if hotel module) |
| E4 | **Data residency and responsibility**: hosting region decision and a clear policy on tenant data liability | DECIDE |
| E5 | **Legal review of GST logic** by a chartered accountant before launch | MVP |

### F. Pilot-first validation (before full build)
Interview 2 to 3 hotels or restaurants and collect:
- Current software, price paid, top complaints.
- Printer and device setup, internet reliability.
- Must-have versus nice-to-have features.
- Willingness to pay and preferred pricing model.

Use the findings to confirm the MVP scope and resolve the DECIDE items above.

---

## 14. Open Questions

1. Single outlet restaurants only, or chains and hotel groups from day one?
2. Is the PMS (rooms) in scope for launch or integrated with an existing PMS?
3. Pricing model: per outlet, per user, or per bill?
4. Is liquor billing (state VAT or excise rules) needed at launch, and in which states?
5. Hardware support: which printers and POS devices?
6. Do we need an offline-first mode for launch?
7. Hosting region and any data residency needs?
