# Development Plan: Hotel & Restaurant Billing SaaS

| | |
|---|---|
| **Based on** | [PRD.md](PRD.md) v1.0 |
| **Status** | Draft v1.0 |
| **Audience** | Engineering lead, developers, QA, product owner |

> All durations and team sizes are planning estimates. Re-estimate after Phase 0 when the team's real velocity is known.

---

## 1. Plan Summary

| Item | Plan |
|---|---|
| Approach | Agile, 2-week sprints, one deployable product, tenant-aware from day one |
| Architecture | Modular monolith (single codebase, single deployment) with clear module boundaries |
| Tenancy | Shared PostgreSQL schema, `tenant_id` on every table, Row Level Security |
| Team (suggested) | 1 tech lead, 2 backend, 2 frontend, 1 QA, 1 product owner (part-time), 1 designer (part-time), 1 DevOps (part-time) |
| MVP target | About 20 to 24 weeks from kickoff (about 10 to 12 sprints) |
| Pilot | 2 to 3 hotels from Sprint 8 onward |
| Public launch | After pilot exit criteria are met (Section 12) |

**Why a modular monolith:** one deployment means a fix goes live for every hotel at once. Microservices would multiply deployments and slow that down. Modules can be split later if scale demands.

---

## 2. Phases at a Glance

| Phase | Name | Duration | Outcome |
|---|---|---|---|
| 0 | Discovery and Setup | 3 to 4 weeks | Decisions made, design ready, repo and pipelines running |
| 1 | Platform Foundation | 4 to 5 weeks | Tenancy, auth, RBAC, both admin shells, audit log |
| 2 | Core POS (MVP) | 8 to 10 weeks | Menu, tables, orders, KOT, billing, GST, printing, offline |
| 3 | Pilot and Hardening | 4 to 5 weeks | Reports, migration tool, backups, pilot hotels live, fixes |
| 4 | Launch | 2 weeks | Public release, support running |
| 5 | Operations Expansion | 6 to 8 weeks | Inventory, KDS, subscriptions, advanced reports |
| 6 | Hotel Module | 6 weeks | Room folio, PMS basics, room GST |
| 7 | Growth | 8+ weeks | QR menu, aggregators, CRM, Tally, e-invoice |

Phases 0 to 4 are the MVP. Phases 5 to 7 follow the roadmap in the PRD.

---

## 3. Phase 0: Discovery and Setup (Weeks 1 to 4)

### Goals
Close the open decisions, validate with real users, and prepare everything the team needs to start building.

### Activities
| # | Task | Owner | Done when |
|---|---|---|---|
| 0.1 | Interview 2 to 3 hotels or restaurants (PRD Section 13A-F) | Product | Findings document written |
| 0.2 | Decide DECIDE items: hardware list, printing approach, pricing model, liquor scope, hosting region | Product + Tech lead | Decision log signed off |
| 0.3 | Confirm MVP scope and cut list | Product | Scope frozen and written |
| 0.4 | GST rules workshop with a CA (restaurant, hotel, service charge, alcohol) | Product | Written GST rule sheet |
| 0.5 | UX research and wireframes for POS, table view, billing, both admin panels | Designer | Clickable prototype tested with 3 users |
| 0.6 | Design system: colours, components, large touch targets for tablets | Designer | Component library in Figma |
| 0.7 | Architecture design document and ADRs (architecture decision records) | Tech lead | Reviewed and approved |
| 0.8 | Printing proof of concept: print a KOT to a real thermal printer from the chosen approach | Backend + DevOps | Prints reliably on 2 printer models |
| 0.9 | Offline proof of concept: take an order with the network off, sync after | Frontend | Works with no duplicate orders |
| 0.10 | Repo, branching model, coding standards, CI skeleton, environments (dev, staging) | DevOps | Pipeline green on an empty app |
| 0.11 | Backlog written: epics, user stories, acceptance criteria | Product | Sprints 1 to 4 ready |

### Exit criteria
- All DECIDE items resolved and recorded.
- Printing and offline proofs of concept both work. If either fails, the approach changes before Phase 1.
- Design prototype approved.

---

## 4. Phase 1: Platform Foundation (Weeks 5 to 9, Sprints 1 to 3)

### Goals
Everything the product sits on: tenancy, security, access control and both admin panels' shells.

### Sprint 1: Core infrastructure
- Project scaffolding: backend, web app, shared types, lint, format, commit hooks.
- Database setup, migration tooling, seed scripts.
- Multi-tenancy core: `tenant_id` on all tables, shared data-access layer, **Row Level Security policies**.
- Automated **cross-tenant leak test** suite in CI. It runs on every build from now on.
- Config service: key-value tenant configuration with defaults.
- Feature flag service (per tenant, per plan, percentage).
- Logging, error tracking, metrics tagged with `tenant_id`.

### Sprint 2: Identity and access
- Tenant and outlet model.
- Authentication: login, sessions or tokens, password reset, OTP, optional 2FA.
- Role-based access control with a permission matrix.
- Manager PIN for sensitive actions.
- Audit log (immutable, append-only).
- Subdomain-based tenant resolution.

### Sprint 3: Admin shells
- **Super Admin Panel v1:** login with mandatory 2FA, tenant list, create tenant (onboarding wizard), suspend or activate, feature flag toggles, GST rate table editor.
- **Hotel Admin Panel v1:** dashboard shell, business and outlet profile, staff and roles, tax and charges settings.
- Impersonation with reason and audit log.
- Plans table (data only; billing comes later).

### Exit criteria
- Two test tenants cannot see each other's data (leak tests pass).
- A new tenant can be created from the Super Admin panel and its owner can log in.
- Role permissions are enforced on the server, not only hidden in the UI.
- Deploys to staging automatically.

---

## 5. Phase 2: Core POS, the MVP (Weeks 10 to 19, Sprints 4 to 8)

### Sprint 4: Menu management
- Categories, items, variants, veg/non-veg, images.
- **Add-on groups and modifiers** with min and max rules.
- Tax group per item, kitchen section mapping, availability toggle.
- Per-outlet pricing, time-based menus.
- Bulk import and export (CSV/Excel) with validation.

### Sprint 5: Tables and ordering
- Sections and tables, floor plan view with live status through WebSocket.
- Open table, guest count, captain assignment.
- Order screen: add items with modifiers and notes, search, categories.
- Order types: dine-in, takeaway (with token number), delivery.
- Transfer table and merge tables.

### Sprint 6: KOT and kitchen
- KOT generation split by kitchen section.
- **Print service**: local print agent (per the Phase 0 decision), per-section routing, retry, failure alerts.
- Cancel and void item with reason, role check and PIN.
- Offline queue for order and KOT creation with **idempotency keys** so retries never duplicate.

### Sprint 7: Billing and GST
- Bill generation from the running order.
- **GST engine:** CGST/SGST/IGST, inclusive and exclusive pricing, rate lookup from the effective-dated rate table, round-off, alcohol in a separate tax group.
- Service charge, packaging and delivery charges, discounts (percent, flat, coupon with approval limits).
- Sequential invoice numbering per tenant, outlet and financial year (race-safe).
- Bill templates, 58 mm and 80 mm thermal, A4 PDF, FSSAI number on the bill.
- Split bill (by item), merge bills.

### Sprint 8: Payments and day close
- Payment modes: cash, card, UPI, split, part payment.
- UPI QR generation, payment gateway integration (one provider).
- Credit notes and reprint with duplicate marking.
- Day open and close, shift cash count, day-end (Z) report.
- Table status lifecycle completed (vacant, running, bill printed, cleaning).
- Offline billing and sync, conflict handling tested.

### Phase 2 exit criteria
- A full dinner-service simulation runs with several tables, KOTs, splits, payments and a day close, with no manual database fixes.
- GST output reviewed and approved by the CA against at least 20 real-world sample bills.
- Network cut during service: orders, KOTs and bills still work and sync correctly.
- Load test passes (Section 9).

---

## 6. Phase 3: Pilot and Hardening (Weeks 20 to 24, Sprints 9 to 10)

### Sprint 9: Operations readiness
- Reports v1: sales (item, category, section, waiter, payment mode), GST report, discount and cancellation report, export to Excel and PDF.
- **Data migration tool:** import menu, items and customers from Excel with preview and error report.
- Tenant data export and exit flow.
- **Per-tenant backup and restore** tested end to end.
- Per-tenant rate limits and quotas.
- Onboarding checklist, demo data, in-app help.

### Sprint 10: Pilot
- Install at 2 to 3 pilot hotels, with on-site support in the first week.
- Daily feedback loop; bug triage twice a day.
- Fix, release and verify using the "fix once" pipeline (Section 10).
- Performance tuning from real data.
- Security review and external penetration test.

### Exit criteria
See Section 12 (launch readiness).

---

## 7. Phase 4: Launch (Weeks 25 to 26)

- Marketing site: sign-up, pricing, free trial, demo booking.
- Legal documents live: terms, privacy policy, data processing agreement, SLA.
- Support set up: ticketing, in-app chat, support hours, escalation path.
- Runbooks and on-call rotation.
- Staged launch: invite-only first, then open sign-up.
- Monitoring dashboards reviewed daily for the first 2 weeks.

---

## 8. Phases 5 to 7: After MVP

### Phase 5: Operations Expansion (6 to 8 weeks)
Inventory and recipes, purchase and vendor management, Kitchen Display Screen, subscription and plan billing, owner mobile PWA, advanced reports, multi-outlet stock transfer, liquor module (if scoped in).

### Phase 6: Hotel Module (6 weeks)
Room master and tariff, check-in and check-out, post restaurant bill to room folio, room service orders, combined folio, room GST slabs.

### Phase 7: Growth (8+ weeks)
QR menu and self-order, Zomato/Swiggy integration, CRM and loyalty, Tally export, e-invoicing, public API with versioning, internal business analytics.

Each later phase follows the same sprint rhythm and the same quality gates.

---

## 9. Quality and Testing Strategy

| Test type | What | When |
|---|---|---|
| Unit tests | Business logic, especially the GST engine and numbering | Every commit |
| Integration tests | API plus database, with RLS on | Every commit |
| **Tenant isolation tests** | Try to read and write across tenants through every endpoint | Every build, blocking |
| Migration tests | Apply migrations on a copy of production-shaped data | Before every release |
| GST test pack | Table of sample bills with expected taxes, reviewed by the CA | Every commit touching tax |
| End-to-end tests | Order to bill to payment flows in a browser | Every build on staging |
| Offline and sync tests | Network cut, retries, duplicate prevention | Every sprint |
| Device and printer tests | Real tablets and printers from the hardware list | Every sprint from Sprint 6 |
| Load tests | Target: 500 tenants, 5,000 concurrent users, dinner-rush bursts | Before pilot and before launch |
| Security tests | OWASP checks, dependency scanning, penetration test | Continuous plus before launch |
| UAT | Pilot hotels and internal staff use real scenarios | Phase 3 |

**Definition of Done (every story):**
code reviewed, tests written and passing, tenant-isolation tests passing, audit log added where money or permissions are involved, no new lint errors, documentation updated, demonstrated on staging.

---

## 10. "Fix Once, Applies to All": Release and Support Process

### Release pipeline
1. Merge to main after review and green CI.
2. Auto-deploy to **staging** (seeded with several tenants and masked data).
3. Automated end-to-end and isolation tests.
4. **Canary release:** enabled for a few tenants through a feature flag.
5. Watch errors and metrics tagged by tenant for a set period.
6. Roll out to all tenants. One-click rollback stays available.

### Database changes
Use **expand, migrate, contract**: add new columns or tables first, deploy code that works with both old and new, backfill, then remove the old structure in a later release. Never a breaking migration in a single step.

### Bug handling
1. Ticket is created and tagged with the tenant and severity.
2. Reproduce on staging with that tenant's configuration.
3. Fix in the single codebase and add a regression test.
4. Release through the pipeline. Tell the reporting tenant.
5. If the problem is configuration only, fix it from the admin panel, no deploy.

| Severity | Example | Target response | Target fix |
|---|---|---|---|
| S1 | Cannot bill, data leak, wrong GST on all bills | 15 minutes | Same day, hotfix |
| S2 | Feature broken for some tenants, printing failures | 2 hours | 2 days |
| S3 | Minor bug with workaround | 1 business day | Next sprint |
| S4 | Cosmetic or request | 3 business days | Backlog |

Targets are suggestions to confirm with the support model decision.

---

## 11. Infrastructure and DevOps

- **Environments:** local, dev, staging, production. Production data never copied to lower environments without masking.
- **CI/CD:** build, lint, test, security scan, container image, automatic deploy to staging, manual approval to production.
- **Hosting:** managed PostgreSQL with point-in-time recovery, application containers behind a load balancer, Redis, object storage with tenant-prefixed paths, CDN. Region per the Phase 0 decision.
- **Backups:** daily full, point-in-time recovery, tested restore every quarter, per-tenant logical export.
- **Disaster recovery:** documented RPO and RTO targets (suggested: RPO 15 minutes, RTO 2 hours), a restore drill before launch.
- **Observability:** centralized logs, error tracking, metrics and traces, all tagged by tenant and outlet; alerts on error rate, latency, queue lag, failed prints.
- **Secrets:** in a secrets manager, never in the repo.
- **Cost tracking:** infrastructure cost per tenant, reviewed monthly.

---

## 12. Launch Readiness Checklist

**Product**
- [ ] Pilot hotels ran at least 2 weeks of live service without S1 issues.
- [ ] Pilot hotels agree they would continue using it.
- [ ] Onboarding of a new tenant takes under 30 minutes without engineering help.

**Quality**
- [ ] All MVP acceptance criteria met.
- [ ] Zero open S1 or S2 bugs.
- [ ] Tenant isolation tests pass; penetration test findings fixed.
- [ ] Load test targets met.

**Compliance**
- [ ] CA has signed off on GST logic and sample bills.
- [ ] FSSAI number and mandatory invoice fields present.
- [ ] Legal documents published; DPDP Act requirements reviewed.

**Operations**
- [ ] Backup and restore (full and per-tenant) drilled successfully.
- [ ] Monitoring, alerts and on-call rotation active.
- [ ] Support team trained; runbooks written.
- [ ] Rollback procedure rehearsed.

---

## 13. Governance and Ways of Working

| Item | Practice |
|---|---|
| Sprint rhythm | Planning (day 1), daily stand-up, review and demo (last day), retrospective |
| Backlog | Product owner owns priority; changes to scope mid-sprint go through the tech lead |
| Branching | Trunk-based with short-lived branches and pull requests |
| Code review | At least one reviewer, mandatory for anything touching tenancy, money or permissions |
| Decisions | Recorded as ADRs in the repo |
| Customisation requests | Must become a configuration option or flag for all tenants; no tenant-specific code |
| Status reporting | Weekly written update: progress, risks, decisions needed |
| Stakeholder demo | End of every sprint |

---

## 14. Risks and Mitigations (Delivery)

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Printing is unreliable on real hardware | High | High | Proof of concept in Phase 0; supported printer list; print retry and alerts |
| Offline sync causes duplicate or lost bills | Medium | High | Idempotency keys, sync tests every sprint, pilot with real network cuts |
| GST logic errors | Medium | High | CA review, GST test pack, rates in data not code |
| Tenant data leak | Low | Critical | RLS, blocking leak tests, security review |
| Scope creep from hotel-specific requests | High | Medium | Config-or-flag rule, frozen MVP scope, change control |
| Estimates too optimistic | High | Medium | Re-estimate after Phase 1; keep buffer of about 15 percent; cut list ready |
| Key person dependency | Medium | Medium | Pair on core modules, documentation, ADRs |
| Pilot hotels unavailable or unhappy | Medium | High | Line up 3 pilots, not 2; weekly check-ins; clear benefits |
| Cloud cost higher than expected | Medium | Medium | Per-tenant cost tracking, load tests early, quotas |

### Cut list (if time runs short, drop in this order)
1. Coupons and advanced discount rules
2. Split bill by person (keep split by item)
3. Time-based menus
4. Floor plan drag-and-drop editor (use a simple grid)
5. Scheduled report delivery

Do not cut: tenant isolation, GST correctness, offline mode, printing, audit log, backups.

---

## 15. Milestone Timeline

| Week | Milestone |
|---|---|
| 4 | Decisions closed, prototype approved, proofs of concept pass |
| 9 | Platform foundation done: tenants, auth, RBAC, admin shells |
| 12 | Menu and table ordering working on staging |
| 15 | KOT, printing and offline working on real hardware |
| 17 | Billing and GST complete; CA review begins |
| 19 | **MVP feature complete** |
| 22 | Pilot hotels live |
| 24 | Pilot exit review |
| 26 | **Public launch** |

---

## 16. Immediate Next Steps (First 2 Weeks)

1. Confirm team and roles; appoint the product owner and tech lead.
2. Book interviews with 3 pilot candidates.
3. Hold the decision meeting for hardware, printing, pricing, liquor and hosting region.
4. Order two thermal printer models and a test tablet.
5. Book a session with a CA for the GST rule sheet.
6. Start the architecture document and repo setup.
7. Write the backlog for Sprints 1 to 3.
