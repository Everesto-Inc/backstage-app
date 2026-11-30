# How the main flows work

Each flow below is written the same way: **who** may start it, a **sequence diagram**, then **what can go wrong**.
The rule behind all of them: *Backstage changes git and tool settings; ArgoCD, GitHub Actions and External Secrets
do the rest.*

## 1. Sign-in

**Who:** anyone with a GitHub account **that exists as a `User` in `everesto-catalog/platform/org.yaml`**.

```mermaid
sequenceDiagram
  actor U as User
  participant FE as Backstage UI
  participant BE as Backstage backend (auth)
  participant GH as GitHub OAuth
  participant CAT as Catalog (org.yaml)
  U->>FE: click "Sign in with GitHub"
  FE->>GH: OAuth redirect
  GH-->>BE: code → GitHub username (e.g. babu755)
  BE->>CAT: User entity named "babu755"?
  alt found
    CAT-->>BE: user + groups (orchid-maintainers, …)
    BE-->>U: Backstage token (identity + ownership refs)
  else not found
    BE-->>U: "Failed to sign-in, unable to resolve user identity"
  end
```

- Resolver: `usernameMatchingUserEntityName` (app-config.production.yaml). There is **no** auto-sign-up.
- A person becomes a user when someone adds them as a member (flow 6), which writes the `User` into `org.yaml`.
- Locally: the Guest provider signs you in as `user:default/jacer7` (only when `NODE_ENV !== 'production'`).

## 2. Create a DevOps Space

**Who:** owner (platform-team) or the entity's managers (`<entity>-admins`). Code: `everestoSpaces.ts`.

```mermaid
sequenceDiagram
  actor M as Entity manager
  participant BE as Backstage
  participant CAT as everesto-catalog (git)
  participant GH as GitHub
  M->>BE: POST /entities/blackbuck/spaces {name: "lotus"}
  BE->>BE: role check · flower name free? (catalog + repos)
  BE->>CAT: ONE commit: spaces/lotus.yaml (System + team Group + 4 role Groups) + line in all.yaml
  BE->>BE: catalog refresh → visible in seconds
  BE->>GH: access sync → teams lotus-managers / -maintainers / -developers
```

Nothing is created in the cluster yet — namespaces, ArgoCD projects and Infisical projects come **per application**,
at *Create deployment*.

## 3. Create pipeline (a new repository with CI)

**Who:** developers and up of the chosen space. The dialog (`CreatePipelineDialog.tsx`) opens the Software Template
`template:default/create-pipeline` pre-filled; the template steps are in `everesto-catalog/templates/create-pipeline`.

```mermaid
sequenceDiagram
  actor D as Developer
  participant SC as Scaffolder (template)
  participant GH as GitHub
  participant SQ as SonarQube
  participant CAT as everesto-catalog
  D->>SC: run create-pipeline {space, name, stack, tools}
  SC->>SC: everesto:space:require-member (developer+ of THAT space?)
  SC->>SC: fetch:template skeleton (python / java / react / repository) + common docs + dependabot
  SC->>GH: publish:github → Everesto-Inc/<name> (public by default)
  SC->>CAT: everesto:app:register → platform/apps.yaml  "<name>: <space>"
  SC->>GH: everesto:github:secure-repo → secret scanning + push protection
  opt SonarQube on
    SC->>SQ: everesto:sonarqube:setup → project + token
    SQ-->>GH: token stored directly as encrypted Actions secret SONAR_TOKEN
  end
  SC->>SC: catalog:register → the Component appears in the space
  GH->>GH: first push → Loop CI runs (tests, Gitleaks, Semgrep, SonarQube, image + Trivy)
```

The new repo's `ci.yml` is **one call** of `Everesto-Inc/loop/.github/workflows/pipeline.yml` with switches
(`everestoLoop.ts`). *Import repository* does the same for an existing repo, but through a **pull request** — nothing
changes until a human merges it (`everestoImport.ts`).

## 4. Create deployment (CI app → running on K3s)

**Who:** maintainers and up (checked in the backend). Code: `everestoDeploy.ts` + `everestoManifests.ts` +
`everestoTenants.ts`. **Infisical runs first**: if it fails, nothing else is created.

```mermaid
sequenceDiagram
  actor M as Maintainer
  participant BE as Backstage
  participant RD as Redis (shared)
  participant INF as Infisical
  participant GH as GitHub
  participant GOB as gitops-backstage
  participant AR as ArgoCD
  participant K as K3s
  M->>BE: POST /apps/<repo>/deployment {short name, port, secrets, config, redis?, public URL?}
  opt Redis switch
    BE->>RD: ACL user <space>-<repo>, key pattern <user>:*
  end
  BE->>INF: project <space>-<repo>-gitops · env dev · secrets (or CHANGE_ME) · identity eso-<repo> (viewer)
  BE->>GH: new public repo <repo>-gitops: apps/dev/*, argocd/argocd.yaml, argocd/secret-stores.yaml, docs
  BE->>GH: catalog Resource <repo>-gitops (dependsOn the app)
  BE->>GOB: platform/tenants/<space>/<repo>.yaml — Namespace, ResourceQuota, LimitRange,<br/>NetworkPolicy, RoleBinding (Backstage read), ClusterSecretStore, ArgoCD Application
  BE->>INF: ESO login of eso-<repo> into project platform-eso (nobody sees it)
  BE-->>M: "created — open ArgoCD and click Sync"
  AR->>GOB: root app platform-tenants sees the new file (~3 min)
  AR->>K: namespace + guardrails + Application dev-<repo>
  M->>AR: Sync (manual by design)
  K->>INF: ExternalSecret → Kubernetes Secret
  K->>K: pods start
```

**Naming** (env first): ArgoCD app `dev-<repo>`, namespace `dev-<short>`, URL `https://<repo>-dev.everesto.live`.

**What can go wrong** — the *status chain* on the CD tab (`everestoStatus.ts`) answers it in plain words, step by
step: deployment in git → ArgoCD app exists → cluster login (ESO) → secret store valid → synced → secrets → pods.

## 5. Deploy to dev · Promote to prod

**Who:** deploy to dev = maintainers+ (developers for "Run build"); promote = managers.

```mermaid
sequenceDiagram
  actor M as Maintainer / Manager
  participant BE as Backstage
  participant GH as <repo>-gitops
  participant AR as ArgoCD
  M->>BE: GET /apps/<repo>/builds → last 5 images in ghcr.io
  M->>BE: POST /apps/<repo>/deploy {tag}
  BE->>GH: commit apps/dev/kustomization.yaml newTag: <tag>
  M->>AR: Sync dev-<repo>
  M->>BE: POST /apps/<repo>/promote
  BE->>GH: pull request: apps/prod tag := dev tag<br/>(first time: also apps/prod, prod secrets as CHANGE_ME, argocd-prod.yaml)
  Note over GH: CODEOWNERS: apps/prod → managers · 1 approval · last pusher can't approve
  M->>AR: after merge → Sync prod-<repo>
```

**CI never deploys.** A green build only produces an image; a human picks it.

## 6. Add or remove a member

**Who:** owner gives any role; managers give maintainer/developer/viewer; maintainers give developer/viewer.
Code: `everestoMembers.ts`.

```mermaid
sequenceDiagram
  actor M as Manager
  participant BE as Backstage
  participant GH as GitHub
  participant CAT as everesto-catalog
  M->>BE: POST /spaces/orchid/members {username, role}
  BE->>GH: does the GitHub user exist?
  BE->>CAT: ONE commit: User in platform/org.yaml (if new) + username in spaces/orchid.yaml role group
  BE->>GH: org invitation with the team — or team membership if already in the org
```

Removing takes the user out of that **team** only; their org account stays (they may be in other spaces).

## 7. Access sync (every 30 minutes, and on demand)

**Why:** Backstage is the source of truth for who is in which role; the tools must follow — and drift made by hand
must be repaired. Code: `everestoAccess.ts`, `everestoSonarAccess.ts`; scheduled in `everestoInsights.ts`.

```mermaid
flowchart LR
  CAT[(catalog groups<br/>spaces/*.yaml + org.yaml)] --> SYNC{{access sync<br/>every 30 min}}
  REG[(platform/apps.yaml)] --> SYNC
  SYNC --> T[GitHub teams<br/>space-developers: push · -maintainers: maintain]
  SYNC --> R[ruleset everesto-main<br/>PR only, no force-push]
  SYNC --> CO[CODEOWNERS<br/>apps/prod → managers]
  SYNC --> AR[argocd-rbac-cm in gitops-backstage<br/>dev sync: developers · prod: managers]
  SYNC --> SQ[SonarQube groups + private projects]
```

Safety rules built in: an **empty** `platform-team` is treated as a read error (nobody is removed); platform repos
(domain `platform`) are never touched; nobody ever gets GitHub `admin`.
