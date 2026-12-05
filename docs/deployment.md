# Deployment & configuration

This page covers the **code side**: how a commit becomes a tested image, and which configuration files the image
carries. What happens in the cluster (the Helm chart, secrets, monitoring, rollback, the runbook) is documented with
the deployment itself, in [backstage-app-gitops](/catalog/default/resource/backstage-app-gitops/docs).

## From a commit to production

```mermaid
flowchart LR
  C[push to main<br/>backstage-app] --> L{{Loop v1.2 — in parallel}}
  L --> G1[Gitleaks]
  L --> T1[Trivy deps]
  L --> TS[tests: ci/test.sh<br/>audit · tsc · jest + coverage]
  L --> LI[lint: ci/lint.sh<br/>ESLint + hadolint]
  L --> SG[Semgrep]
  L --> IM[image build<br/>packages/backend/Dockerfile<br/>+ Trivy scan]
  TS --> SQ[SonarQube]
  G1 & T1 & LI & SG & IM & SQ --> P[publish<br/>ghcr.io/everesto-inc/backstage:sha-xxxxxxx]
  P --> D[job deploy: tag →<br/>backstage-app-gitops apps/prod/values.yaml]
  D --> AR[ArgoCD prod-backstage<br/>auto-sync]
```

- **CI is Loop**, the same shared pipeline as every app (`.github/workflows/ci.yml`). Every check runs as its own job,
  in parallel; the image is published only when **all** of them pass. Backstage-specific steps are two scripts:
  `ci/test.sh` (install, `yarn npm audit` high+, `tsc`, Jest with coverage) and `ci/lint.sh` (ESLint on the whole
  repo). Both run in `node:22` and work locally too: `bash ci/test.sh`.
- **The Dockerfile builds everything** (`packages/backend/Dockerfile`, three stages: build → production
  dependencies → runtime), so nothing has to be built on the host first. Docker layers are cached in GitHub Actions:
  `yarn install` only reruns when a `package.json` or `yarn.lock` changes. Build locally with
  `docker build -f packages/backend/Dockerfile .` (needs ~6 GB of memory for Docker).
- **Deploy is automatic**: the `deploy` job bumps the tag in backstage-app-gitops (deploy key, secret `GITOPS_DEPLOY_KEY`), and ArgoCD
  syncs `prod-backstage` by itself. Expect ~2 minutes of downtime while the new pod starts (`Recreate`).
- Docs-only changes (`docs/**`, `*.md`, `mkdocs.yml`, `catalog-info.yaml`) start no pipeline. A newer push to the
  same branch cancels the running one.
- Roll back = revert the tag commit in backstage-app-gitops: see its docs → *From a commit to production*.

## Configuration files

| File | Loaded | Holds |
|---|---|---|
| `app-config.yaml` | always | base + local defaults (SQLite in memory, local catalog file) |
| `app-config.local.yaml` | `yarn start` only (gitignored) | Guest signed in as `jacer7` |
| `app-config.production.yaml` | in the container | real URL, CSP, Postgres + TLS, GitHub auth + App, catalog location, SonarQube, Infisical, Redis, TechDocs local builder, `everesto.accessSync.enabled` |

## Secrets

Secrets never touch this repo: they come from Infisical (project `backstage`, env `prod`) through External Secrets.
The full list, how to rotate one and the safe order for adding one are in
[backstage-app-gitops → Secrets and config](/catalog/default/resource/backstage-app-gitops/docs/secrets-and-config/).
