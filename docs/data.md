# Data model

Backstage keeps **very little data of its own**. The truth lives in three places — and knowing which one owns what
is the most important thing on this page.

| Store | Owns | Written by | Why there |
|---|---|---|---|
| **everesto-catalog** (private git repo) | organisation: entities, spaces, roles, users, app → space registry | Backstage (GitHub App) + the owner | reviewable history, no extra database, survives a Backstage rebuild |
| **gitops repos** (`gitops-backstage` = platform, `<app>-gitops` incl. `backstage-app-gitops`) | what runs in the cluster: tenants, guardrails, deployments, ArgoCD roles | Backstage + humans by PR | ArgoCD applies git; the cluster is a copy of git |
| **PostgreSQL** (GCP VM, schema per plugin) | Backstage's *working* data: catalog cache, scaffolder tasks, search index, settings | Backstage plugins (their own migrations) | rebuildable from git + tools; never the source of truth |
| **Tools** (GitHub, Infisical, SonarQube, Redis) | their own objects, kept in line by access sync | Backstage via APIs | each tool stays the system of record for its domain |

## 1. The organisation model (everesto-catalog)

```mermaid
erDiagram
  DOMAIN_ENTITY ||--|| GROUP_ORGANIZATION : "same name (blackbuck)"
  GROUP_ORGANIZATION ||--o| GROUP_ENTITY_ADMINS : "blackbuck-admins (entity managers)"
  DOMAIN_ENTITY ||--o{ SYSTEM_SPACE : "spec.domain"
  SYSTEM_SPACE ||--|| GROUP_TEAM : "same name (orchid)"
  GROUP_TEAM ||--|{ GROUP_ROLE : "children: -managers -maintainers -developers -viewers"
  GROUP_ROLE }o--o{ USER : "spec.members (GitHub usernames)"
  GROUP_ENTITY_ADMINS }o--o{ USER : members
  SYSTEM_SPACE ||--o{ COMPONENT_APP : "spec.system (forced by the registry)"
  APP_REGISTRY ||--|| COMPONENT_APP : "platform/apps.yaml  repo: space"
  COMPONENT_APP ||--o| RESOURCE_GITOPS : "<repo>-gitops dependsOn the app"

  DOMAIN_ENTITY { string name "rare animal, e.g. blackbuck" string owner }
  SYSTEM_SPACE { string name "flower, e.g. orchid" label level "everesto.live/level=space" label entity }
  GROUP_ROLE { string name "orchid-maintainers" label role "manager|maintainer|developer|viewer" }
  USER { string name "GitHub username" string profile_email }
  COMPONENT_APP { string name "repo name" annotation slug "github.com/project-slug" annotation sonar "sonarqube.org/project-key" }
  RESOURCE_GITOPS { string name "<repo>-gitops" string type "gitops" }
  APP_REGISTRY { string repo string space }
```

Files: `platform/org.yaml` (platform-team + all users) · `entities/<animal>.yaml` · `spaces/<flower>.yaml` ·
`apps/<repo>.yaml` (imported apps) · `platform/apps.yaml` (registry) · `all.yaml` (the one Location Backstage reads).

!!! warning "The registry beats the repo"
    A tenant repo's own `catalog-info.yaml` says `spec.system: orchid` — but anyone who can merge there could change
    it to another space and borrow that space's roles. So **`platform/apps.yaml` decides**, and the catalog guard
    (`everestoCatalogGuard.ts`) overwrites `spec.system`/`spec.owner` of tenant entities with the registry value.

## 2. What one deployment creates (git → cluster)

```mermaid
erDiagram
  TENANT_FILE ||--|| NAMESPACE : "dev-<short>"
  TENANT_FILE ||--|| RESOURCE_QUOTA : "app x (replicas+1) + 128Mi, max 1536Mi"
  TENANT_FILE ||--|| LIMIT_RANGE : defaults
  TENANT_FILE ||--|| NETWORK_POLICY : "no traffic from other tenants"
  TENANT_FILE ||--|| ROLEBINDING : "Backstage may read the namespace"
  TENANT_FILE ||--|{ CLUSTER_SECRET_STORE : "infisical-<repo>-<env>"
  TENANT_FILE ||--|{ ARGO_APPLICATION : "<env>-<repo>"
  TENANT_FILE ||--|| EXTERNAL_SECRET_LOGIN : "infisical-<repo>-auth (ns external-secrets)"
  ARGO_APPLICATION ||--|| GITOPS_REPO_PATH : "<repo>-gitops apps/<env>"
  GITOPS_REPO_PATH ||--|{ K8S_WORKLOAD : "Deployment, Service, Ingress, ExternalSecret, (CronJobs)"
  CLUSTER_SECRET_STORE ||--|| INFISICAL_PROJECT : "<space>-<repo>-gitops / env"
  INFISICAL_PROJECT ||--|| ESO_IDENTITY : "eso-<repo> (viewer)"
  APPPROJECT_SPACE ||--o{ ARGO_APPLICATION : "project <space>: own namespaces + repos only"
```

- **Tenant file:** `gitops-backstage/platform/tenants/<space>/<repo>.yaml`, applied by the root app `platform-tenants`
  (project `platform`). Tenants **cannot** change these guardrails — their ArgoCD project may only create app kinds.
- **App files:** `<repo>-gitops/apps/<env>/` — the tenant's own manifests (they can edit them by PR).

## 3. PostgreSQL (Backstage's working data)

`pluginDivisionMode: schema` → each plugin has **its own schema** in database `backstage`, created and migrated by
the plugin itself. We never write SQL against them; if one is lost, Backstage rebuilds it (catalog re-reads git,
search re-indexes).

| Schema | Main tables (owned by Backstage, not us) | Rebuildable? |
|---|---|---|
| `catalog` | `refresh_state` (one row per entity + next refresh), `final_entities` (processed JSON), `relations`, `search`, `locations` | yes — re-read from git |
| `scaffolder` | `tasks` (one per template run), `task_events` (the log) | history only |
| `search` | the Postgres full-text index (catalog + TechDocs) | yes — re-indexed |
| `auth` | signing keys, sessions | yes — users sign in again |
| `user-settings`, `notifications`, `announcements` | per-user settings, notifications, posts | small; announcements would be lost |

Connections: each plugin has its own pool (catalog max 2, scaffolder max 2, others max 1). The GCP Postgres allows
~100 connections — keep pools small when adding plugins.

## 4. State held in tools

| Tool | Objects per space / app | Named |
|---|---|---|
| GitHub | teams per role · ruleset `everesto-main` · CODEOWNERS · repos `<repo>`, `<repo>-gitops` | `<space>-developers`, `<space>-maintainers`, `<space>-managers` |
| Infisical | one project per deployed app, envs `dev` / `prod`; identity per app | `<space>-<repo>-gitops`, `eso-<repo>` |
| SonarQube | 4 groups per space; private projects | `<space>-viewers` … `<space>-managers` |
| Redis | one ACL user per app and env, keys `<user>:*` only | `<space>-<repo>`, `<space>-<repo>-prod` |

## 5. Caches (in memory, per pod)

| What | TTL | Where |
|---|---|---|
| pipeline card data per repo | 2 min | `everestoInsights.ts` |
| scorecards | short, per request burst | `everestoInsights.ts` |

A restart empties them — nothing is lost.
