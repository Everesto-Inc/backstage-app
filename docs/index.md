# Backstage — the everesto.live developer portal

> **Who this is for:** a developer joining the platform team. After reading this page you should know what the
> portal does, where its pieces live, and which page to read next. No Backstage experience needed.

**URL:** <https://backstage.everesto.live> · **Code:** `Everesto-Inc/backstage-app` · **Deployed by:**
`Everesto-Inc/backstage-app-gitops` ([its docs](/catalog/default/resource/backstage-app-gitops/docs)) · **Platform
gitops:** `Everesto-Inc/gitops-backstage` (tenant files, ArgoCD config) · **Org data:** `Everesto-Inc/everesto-catalog` (private)

## What it is, in one paragraph

Backstage is the **front door of the platform**. A team (a *DevOps Space*) signs in with GitHub and, without
touching a terminal, can create a repository with a ready CI pipeline, turn it into a deployment on the K3s cluster,
manage its secrets, deploy a build to dev, promote it to prod and invite colleagues. Backstage never runs those
things itself: it **writes to git and calls tool APIs** (GitHub, Infisical, SonarQube, Redis), and the real systems —
GitHub Actions, ArgoCD, External Secrets — do the work. That makes every change reviewable and repeatable.

## The 5-minute tour

```mermaid
flowchart LR
  dev([Developer]) -->|GitHub login| BS[Backstage<br/>backstage.everesto.live]
  BS -->|reads org + spaces| CAT[(everesto-catalog<br/>git: who is who)]
  BS -->|creates repos, teams,<br/>commits, PRs| GH[GitHub<br/>Everesto-Inc]
  BS -->|projects, secrets| INF[Infisical]
  BS -->|projects, groups| SQ[SonarQube]
  BS -->|ACL users| RD[(Redis)]
  GH -->|Loop CI| IMG[(ghcr.io images)]
  BS -->|tenant files| GO[gitops-backstage<br/>+ app-gitops repos]
  GO -->|watched by| ARGO[ArgoCD]
  ARGO -->|creates| K3S[K3s cluster]
  INF -->|ESO pulls secrets| K3S
  BS -.->|read-only| K3S
```

| You want to… | Read |
|---|---|
| understand the moving parts | [Architecture](architecture.md) |
| know what happens when someone clicks *Create deployment* | [How the main flows work](flows.md) |
| know where data lives (git, Postgres, tools) | [Data model](data.md) |
| understand who may do what | [Permissions & roles](permissions.md) |
| ship a change to Backstage | [Deployment & configuration](deployment.md) |
| run, watch or fix the deployed portal | [backstage-app-gitops docs](/catalog/default/resource/backstage-app-gitops/docs) |
| fix something at 2 a.m. | [Operations runbook](operations.md) |
| know *why* it's built this way | [Design decisions](decisions.md) |

## The words you'll hear every day

| Word | Means | Example |
|---|---|---|
| **Entity** | a tenant organisation — named after a rare animal | `blackbuck` |
| **DevOps Space** (space) | one project of an entity, the unit of onboarding — a flower name | `orchid` |
| **Application** | one repo with CI (Loop), optionally with a deployment (`<app>-gitops`) | `agency-backend` |
| **Roles** | owner (platform-team) · entity manager · manager · maintainer · developer · viewer | see [Permissions](permissions.md) |
| **Loop** | the shared GitHub Actions pipeline every app calls | `Everesto-Inc/loop` |

More in the [Glossary](glossary.md).

## Run it on your laptop

```bash
nvm use 22            # node_modules is built for Node 22 (Node 20 breaks better-sqlite3)
yarn install
yarn start            # http://localhost:3000 → "Guest" (signed in as user:default/jacer7)
```

Locally there is no Postgres (in-memory SQLite, wiped on restart) and no secrets: tool calls that need a token
(GitHub App, Infisical, SonarQube) return "not configured" instead of failing. Right after start, Guest may lack
`platform-team` for ~20 s, until the catalog has read `org.yaml`.

!!! tip "Golden rule"
    Backstage **writes git, never the cluster.** If you are tempted to call the Kubernetes API with write access
    from Backstage, stop: commit a file and let ArgoCD apply it. Read [Design decisions](decisions.md) §1.
