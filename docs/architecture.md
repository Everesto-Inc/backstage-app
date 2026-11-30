# Architecture

Three views, from far to close: **context** (who and what Backstage talks to), **containers** (what runs where),
**code** (which file does what). Read them in order.

## 1. Context — Backstage and its neighbours

```mermaid
flowchart TB
  subgraph People
    PT([platform-team<br/>owner])
    MG([space managers /<br/>maintainers / developers / viewers])
  end
  subgraph Portal["Backstage (K3s ns prod-backstage)"]
    FE[Frontend SPA]
    BE[Backend :7007]
  end
  PT & MG -->|HTTPS via Cloudflare → alb Traefik| FE
  FE -->|/api/*| BE

  BE -->|GitHub App: repos, teams, rulesets,<br/>commits, PRs, Actions runs| GH[GitHub org Everesto-Inc]
  BE -->|OAuth sign-in| GHO[GitHub OAuth app]
  BE -->|catalog: org, spaces, apps registry| CAT[(everesto-catalog repo)]
  BE -->|projects, identities, secrets| INF[Infisical<br/>infisical.everesto.live]
  BE -->|projects, groups, measures| SQ[SonarQube<br/>sonar.everesto.live]
  BE -->|ACL users per app| RD[(Redis · tools VM)]
  BE -->|TLS, pinned CA| PG[(PostgreSQL · GCP VM<br/>one schema per plugin)]
  BE -.->|read-only ServiceAccount| K8S[K3s API]
  BE -->|tenant files, ArgoCD roles| GOB[gitops-backstage repo]
  GOB --> ARGO[ArgoCD] --> K8S
```

**Why these arrows matter:** Backstage holds *powerful* credentials (GitHub App, Infisical org admin). Everything
dangerous is therefore (a) behind a role check in the backend and (b) done through git where possible, so the
result is visible, reviewable and revertible.

## 2. Containers — what runs where

| Piece | Runs on | Talks to | Notes |
|---|---|---|---|
| **Frontend** (React SPA, new frontend system) | the browser | the backend only (`/api/...`) | built into the same image, served by the backend |
| **Backend** (Node 22, new backend system) | K3s ns `prod-backstage`, 1 pod, NodePort **30700** | everything above | requests 250m CPU / 768 Mi, limit 1536 Mi |
| **PostgreSQL** | GCP VM (outside OCI) | backend, TLS verified with a pinned CA | `pluginDivisionMode: schema` → one schema per plugin |
| **TechDocs** | inside the backend (builder `local`) | GitHub (reads `docs/` of each repo) | builds MkDocs on first view, stores it locally |
| **Search** | inside the backend, Postgres engine | catalog + TechDocs collators | no Elasticsearch needed |

Request path from the internet: `browser → Cloudflare → alb (Traefik, conf.d/backstage.yml) → NodePort 30700 on
control-plane or argocd node → Service backstage → pod :7007`.

## 3. Backend plugins (packages/backend/src/index.ts)

```mermaid
flowchart LR
  subgraph Stock["Stock Backstage plugins"]
    cat[catalog] --- scaf[scaffolder + GitHub module]
    auth[auth: GitHub provider<br/>guest only if NODE_ENV≠production] --- perm[permission]
    td[techdocs] --- srch[search: pg engine,<br/>catalog + techdocs collators]
    k8s[kubernetes] --- notif[notifications + signals]
    sq[sonarqube] --- ann[announcements] --- mcp[mcp-actions]
  end
  subgraph Ours["Our modules (packages/backend/src/modules)"]
    pol[permissionPolicy<br/>replaces allow-all]
    guard[everestoCatalogGuard<br/>space = app registry]
    act[everestoActions<br/>template actions]
    ins[everestoInsights<br/>/api/everesto router]
    radar[techRadar]
  end
  perm --> pol
  cat --> guard
  scaf --> act
```

## 4. Code map — our backend modules

`everestoInsights.ts` is the **only HTTP router** (`/api/everesto/*`). Every route checks the caller's role itself,
then calls one of the flow modules below. Pure modules (no I/O) are marked ◇ — they are the easiest to unit-test.

| Area | File | What it does |
|---|---|---|
| Router | `everestoInsights.ts` | ~35 routes: pipeline cards, apps, CD, secrets, config, spaces, members, access sync, scorecards |
| Roles | `everestoRoles.ts` ◇ · `everestoCommon.ts` | role sets (developer < maintainer < manager), "who am I in this space" |
| Registry | `everestoRegistry.ts` · `everestoCatalogGuard.ts` | repo → space (`platform/apps.yaml`); forces `spec.system` to the registry |
| CI | `everestoActions.ts` · `everestoLoop.ts` ◇ · `everestoManage.ts` · `everestoImport.ts` | template actions; generate/flip the Loop `ci.yml`; change tools / delete app; import an existing repo by PR |
| CD | `everestoDeploy.ts` · `everestoManifests.ts` ◇ · `everestoTenants.ts` · `everestoRunbook.ts` ◇ | create / deploy / promote / delete a deployment; the YAML; the platform tenant file; setup commands |
| Secrets & config | `everestoInfisical.ts` · `everestoEnvTemplate.ts` ◇ · `everestoConfigEnv.ts` · `everestoRedis.ts` | Infisical client; read `.env.example` tags; plain env in git; Redis ACL user per app |
| Cluster (read) | `everestoK8s.ts` · `everestoStatus.ts` | ArgoCD sync/health, pods, logs, CronJobs; the plain-language status chain |
| People | `everestoSpaces.ts` · `everestoMembers.ts` | create a space; add/remove a member (commit in everesto-catalog) |
| Access sync | `everestoAccess.ts` · `everestoSonarAccess.ts` | every 30 min: GitHub teams, rulesets, CODEOWNERS, ArgoCD RBAC, SonarQube groups |
| Insight | `everestoPipeline.ts` · `everestoScorecard.ts` | CI runs, scanners, deployed tags (cached 2 min); Bronze/Silver/Gold scorecards |
| Policy | `permissionPolicy.ts` | stock permissions: writes only for `platform-team` |

## 5. Frontend modules (packages/app/src/modules)

| Module | What the user sees |
|---|---|
| `space/` | the **DevOps Space** page: overview, pipelines (CI → CD flow per app), members, secrets, config, cluster tab, scorecard, dialogs (Create space / pipeline / deployment, Import repo) |
| `tools/` | tool tabs on an app: security (scanners), SonarQube, charts |
| `home/` | home page widgets (my spaces, my pull requests) |
| `nav/` · `signIn/` · `theme/` · `techdocsStyle/` | sidebar, GitHub sign-in page, theme, TechDocs styling |

`space/api.ts` is the single place the frontend calls `/api/everesto` — start there when tracing a button.

## 6. Where to look when tracing a button

```text
button in space/*.tsx  →  space/api.ts  →  POST /api/everesto/<route>  →  everestoInsights.ts (role check)
                       →  flow module (everestoDeploy / Members / Manage …)  →  GitHub / Infisical / git
```
