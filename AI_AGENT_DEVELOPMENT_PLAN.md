# Building the Product with AI Agents

| | |
|---|---|
| **Companion to** | [PRD.md](PRD.md) and [DEVELOPMENT_PLAN.md](DEVELOPMENT_PLAN.md) |
| **Status** | Draft v1.0 |
| **Audience** | Tech lead, product owner, developers |

This document explains how to run the same development plan with AI coding agents (such as Claude Code) doing much of the implementation work, and humans owning decisions, review and release.

> Speed gains are not guaranteed. Treat any timeline reduction as a hypothesis to measure in the first two sprints, not as a promise.

---

## 1. Operating Model

**Humans decide and approve. Agents draft, build and check.**

| Humans own | Agents do |
|---|---|
| Product decisions, scope, priorities | Write code, tests and migrations from a clear spec |
| Architecture and the ADRs | Draft designs and options for humans to choose |
| Tenant isolation and security review | Run first-pass reviews and scans |
| GST rules (with the CA) | Implement the rules and the test pack from the written sheet |
| Production deploys and data access | Prepare releases; never push to production alone |
| Customer and pilot communication | Draft docs, release notes, help articles |

The team still needs real engineers. A small team (suggested: 1 tech lead, 2 senior developers, 1 QA, 1 product owner) directs several agents. The seniors review everything that agents produce.

---

## 2. Agent Roles

Each agent has one job, a narrow scope and defined inputs and outputs. These can be separate Claude Code sessions, subagents, or workflows.

| Agent | Job | Input | Output |
|---|---|---|---|
| **Spec agent** | Turn PRD sections into user stories with acceptance criteria | PRD, decisions log | Story files with testable criteria |
| **Architect agent** | Propose designs and compare options for a module | Story, ADRs | Design note with trade-offs (human picks) |
| **Backend agent** | Implement APIs, services, migrations | Approved story and design | Pull request with code and tests |
| **Frontend agent** | Build screens from the design system | Story, Figma tokens, API contract | Pull request with UI and tests |
| **Test agent** | Write unit, integration and end-to-end tests; extend the GST test pack | Story, code | Tests, coverage report |
| **Isolation agent** | Attack for cross-tenant leaks on every new endpoint and table | Pull request | Leak report (blocking) |
| **Review agent** | Independent code review, separate from the author agent | Pull request | Findings by severity |
| **Security agent** | Dependency scan, OWASP checks, secrets scan | Repository | Security report |
| **DevOps agent** | CI/CD, infrastructure files, runbooks | Infra requirements | Config changes for human approval |
| **Docs agent** | Release notes, help articles, API docs, ADR drafts | Merged changes | Documents |
| **Triage agent** | Read bug reports and logs, reproduce, propose a fix | Ticket plus tenant logs (masked) | Reproduction and fix PR |

**Key rule:** the agent that writes code never approves its own work. A different agent reviews, and a human approves.

---

## 3. Workflow for Every Story

```
Human writes or approves story
        |
Spec agent expands acceptance criteria  -->  human confirms
        |
Architect agent (only if non-trivial)   -->  human picks option
        |
Test agent writes failing tests first
        |
Backend / Frontend agent implements until tests pass
        |
CI: lint, unit, integration, isolation, migration tests
        |
Review agent + Isolation agent + Security agent report
        |
Author agent fixes findings
        |
Human reviewer approves  -->  merge  -->  staging  -->  canary  -->  all tenants
```

Small, well-defined stories (a screen, an endpoint, a report) suit agents best. Keep each pull request small enough that a human can review it properly in 15 to 30 minutes.

---

## 4. Setting Agents Up for Success

Agents are only as good as the context and guardrails they have.

### 4.1 Repository guidance file (CLAUDE.md)
Create this on day one and keep it current. It should contain:
- Architecture summary: modular monolith, tenancy model, folder structure.
- **Non-negotiable rules:**
  - Every table has `tenant_id` and an RLS policy.
  - No tenant-specific code (`if tenant == ...`); differences live in config or flags.
  - Money is stored as integer paise, never floats.
  - Invoice numbers are sequential and race-safe; bills are never deleted, only cancelled or credited.
  - GST rates come from the rate table, never hard-coded.
  - All write endpoints are idempotent.
  - Every money or permission change writes an audit log entry.
- How to run the app, tests and linters; naming and code style; migration rules (expand, migrate, contract).
- Definition of Done (copied from the development plan).

### 4.2 Automated guardrails
Rules that agents cannot talk their way around:
- CI blocks merge if the **tenant isolation test suite** fails.
- CI blocks merge if a new table has no `tenant_id` or RLS policy (a schema lint check).
- CI blocks merge on failing GST test pack, lint, type check, or secrets found.
- Branch protection: agents open pull requests; only humans merge.
- Agents work against **dev and staging only**; no production credentials in any agent environment.
- Test data is synthetic or masked. Real customer data never goes into agent sessions.

### 4.3 Permissions and safety
- Give agents the minimum permissions they need; require approval for destructive actions (dropping tables, force-push, deleting data).
- Log what each agent session changed.
- Never put secrets in prompts or the repository.

---

## 5. Where Agents Fit in Each Phase

| Phase | Agent-heavy work | Human-heavy work |
|---|---|---|
| **0 Discovery** | Summarise interview notes, draft the backlog, draft ADR options, build the printing and offline proofs of concept | Interviews, decisions, GST workshop with the CA, design validation |
| **1 Foundation** | Scaffolding, tenancy layer, RBAC, audit log, admin shells, CI pipeline, leak test suite | Tenancy and RLS design review, security model sign-off |
| **2 Core POS** | Menu, tables, orders, KOT, billing screens and APIs, reports, GST engine code, tests | GST rule validation, UX decisions on real tablets, printer and hardware testing |
| **3 Pilot** | Triage agent drafts reproductions and fixes, docs agent writes help content, migration tool | On-site pilot support, customer feedback, penetration test, launch decision |
| **4 Launch** | Marketing site draft, legal template drafts (reviewed by a lawyer), runbooks | Support operations, legal sign-off, go-live |
| **5 to 7** | Same loop for inventory, hotel module, integrations | Product decisions and integration partner contact |

---

## 6. What Should Not Be Left to Agents Alone

- **Tenant isolation design and review.** A leak is the worst failure in the product.
- **GST correctness.** Agents implement the written rules; the CA validates the output.
- **Money logic**: rounding, numbering, refunds. Require human review plus property-based tests.
- **Security-sensitive code**: authentication, sessions, permissions, payment integration.
- **Production deploys, migrations on live data, and data restores.**
- **Hardware behaviour.** Printers and devices must be tested physically.
- **Legal documents**: agents may draft; a lawyer decides.

---

## 7. Adjusted Plan: First Four Sprints

| Sprint | Human focus | Agent focus |
|---|---|---|
| **Pre-sprint** | Decisions, CA session, pilot interviews, design | Spec agent drafts the backlog; prepare CLAUDE.md |
| **1** | Approve tenancy and RLS design | Scaffolding, DB, tenancy layer, leak test suite, CI, flags |
| **2** | Review auth and permission model | Auth, RBAC, audit log, tenant resolution |
| **3** | Review admin UX with pilot users | Super Admin and Hotel Admin shells, onboarding wizard |
| **4** | Menu UX on real tablets | Menu, add-ons, bulk import, tests |

After Sprint 2, review how the agent workflow is performing and adjust story sizes and guardrails.

---

## 8. Immediate Actions

1. Create the repository and write CLAUDE.md with the rules in Section 4.1.
2. Set up CI guardrails (isolation tests, schema lint, GST pack) before any feature code.
3. Run one pilot story end to end through the workflow in Section 3 to tune it.
4. Keep production access away from all agent environments.
