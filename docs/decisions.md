# Design decisions

> Written as short architecture decision records: the problem, what we chose, what we rejected, and the price we
> pay. When you want to change one of these, write a new record instead of quietly working around it.

## 1. Backstage writes git, not the cluster

- **Problem:** creating a deployment touches namespaces, quotas, network policies, secret stores and ArgoCD apps.
- **Chosen:** Backstage commits files (tenant file, `<app>-gitops`), ArgoCD applies them (app-of-apps
  `platform-tenants`). Backstage's cluster access is **read-only**.
- **Rejected:** Backstage calling the Kubernetes API with write rights — one bug or leaked token could change any
  namespace, and nothing would be reviewable.
- **Price:** a deployment appears ~3 minutes later (ArgoCD poll), and every sync is manual.

## 2. The org lives in a git repo, not in Backstage's database

- **Chosen:** spaces, roles, users and the app registry are YAML in the private `everesto-catalog`; Backstage
  commits to it.
- **Why:** full history and blame for free, survives a database loss, easy to review, no extra service.
- **Price:** a change is visible after a catalog refresh (seconds to ~2 min); two quick edits can race (we keep
  each change to ONE commit to make that rare).

## 3. The app registry decides the space — never the app repo

- **Problem:** developers can merge into their own repo; if `catalog-info.yaml` decided the space, a repo could
  claim another space and inherit its roles.
- **Chosen:** `platform/apps.yaml` (platform-controlled) is the only source; the catalog guard overwrites
  `spec.system`. Every permission check goes through the registry.

## 4. Super admin is a platform role, not a "super space"

- **Chosen:** `platform-team` (owner) is separate from all spaces.
- **Rejected:** a special space whose members are admins — a tenant-level membership change would then grant
  platform-wide power, and policy checks get harder to audit.

## 5. Tool access is reconciled, not fired once

- **Chosen:** a scheduled access sync (30 min) makes GitHub teams, rulesets, CODEOWNERS, ArgoCD RBAC and SonarQube
  match the catalog — idempotent, repairs manual drift, has a dry-run *Preview*.
- **Rejected:** one-shot calls at invite time — any manual change in a tool would stay forever.
- **Safety:** empty `platform-team` = read error, never "remove everyone"; nobody gets GitHub `admin`.

## 6. Secrets: Infisical + External Secrets, one project per app

- **Chosen:** each deployed app gets its own Infisical project and viewer identity; a ClusterSecretStore restricted
  to that app's namespace; the ESO login is stored by Backstage in project `platform-eso` — no human copies it.
- **Why:** blast radius of one leaked identity = one app. Backstage shows secret **names**, never values (write-only).
- **Rejected:** one project per space — simpler, but every app could read its neighbours' secrets.

## 7. CI never deploys

- **Chosen:** CI (Loop) builds, scans and pushes an image; a human picks the tag (Deploy to dev) and syncs; prod goes
  through a pull request with code owners.
- **Why:** a green build is not a release decision; prod changes must have four eyes.

## 8. Shared platform services instead of one per app

- **Chosen:** one Redis with an ACL user + key prefix per app and env; one HeatWave MySQL with two users per app.
- **Why:** OCI Always Free has no room for a database per app (A1 at 4 OCPU / 24 GB).
- **Price:** noisy neighbours are possible; isolation is by credentials and key patterns, not by process.

## 9. Postgres outside OCI, schema per plugin

- **Chosen:** Backstage's database on a GCP VM, TLS with a pinned CA, `pluginDivisionMode: schema`, tiny pools.
- **Why:** HeatWave is MySQL (Backstage needs Postgres for its search engine); a Postgres pod would eat the scarce
  A1 memory. Schemas keep plugins from touching each other's tables.

## 10. Guest login only exists outside production

- The Guest provider module is **not loaded** when `NODE_ENV=production` — a config mistake can't enable it.
