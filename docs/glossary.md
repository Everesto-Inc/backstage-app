# Glossary

| Term | Meaning |
|---|---|
| **access sync** | the 30-minute job that makes GitHub, ArgoCD and SonarQube match the roles in the catalog |
| **app registry** | `everesto-catalog/platform/apps.yaml` — which space owns which repo; decides every permission |
| **app-of-apps** | one ArgoCD Application (`platform-tenants`) that creates other Applications from a folder |
| **AppProject** | ArgoCD fence: which repos and namespaces a group of apps may use (one per space) |
| **catalog guard** | backend module that forces a tenant entity's `spec.system` to the registry value |
| **ClusterSecretStore** | ESO object: "how to log in to Infisical" — one per app and env, limited to its namespace |
| **Component / System / Domain / Group / User / Resource** | Backstage catalog kinds — app / space / entity / team or role / person / gitops repo |
| **Create pipeline** | template that creates a repo with Loop CI |
| **Create deployment** | flow that adds Infisical, `<app>-gitops`, a tenant file — the app can then run on K3s |
| **DevOps Space** | one project of an entity (flower name); the unit of onboarding |
| **entity** | a tenant organisation (rare-animal name) |
| **ESO** | External Secrets Operator — copies secrets from Infisical into Kubernetes Secrets |
| **gitops repo** | `<app>-gitops`: what runs per environment (`apps/dev`, `apps/prod`) |
| **guardrails** | quota, limits, network policy, pod security — in the platform tenant file, tenants can't change them |
| **Loop** | the shared CI workflow `Everesto-Inc/loop` every app calls |
| **owner** | the `platform-team` group — super admin |
| **platform-only** | catalog label that hides an entity (and its docs) from everyone outside platform-team |
| **promote** | pull request that copies the dev image tag to prod |
| **scorecard** | Bronze / Silver / Gold standards per app, computed from CI, scanners, docs and deployments |
| **status chain** | the CD tab's step-by-step "why isn't it running yet" |
| **TechDocs** | the docs tab: MkDocs from a repo's `docs/`, built by Backstage |
| **tenant file** | `gitops-backstage/platform/tenants/<space>/<app>.yaml` |
