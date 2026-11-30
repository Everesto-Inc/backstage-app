# Permissions & roles

Two layers protect the portal. Know both before you add a button.

| Layer | Protects | Where |
|---|---|---|
| **Backstage permission policy** | stock features: catalog writes, templates, announcements, hidden platform entities | `permissionPolicy.ts` |
| **Role checks in our routes** | every `/api/everesto/*` action (deploy, secrets, members…) | each route in `everestoInsights.ts`, role sets in `everestoRoles.ts` |

## Roles

```mermaid
flowchart TB
  OWN[owner = platform-team<br/>everything, every space] --> EM[entity manager<br/>blackbuck-admins = manager of every space of the entity]
  EM --> MG[manager<br/>promote to prod · prod secrets · delete apps · members]
  MG --> MT[maintainer<br/>create CI / CD · deploy to dev · tools · delete deployments]
  MT --> DV[developer<br/>create pipelines · PR-only pushes · dev secrets · Run build]
  DV --> VW[viewer<br/>read everything in the space · secret NAMES only]
```

Each role includes everything below it. One person can hold several roles (the union counts).

| Action | viewer | developer | maintainer | manager | owner |
|---|:-:|:-:|:-:|:-:|:-:|
| see the space, pipelines, secret names | ✓ | ✓ | ✓ | ✓ | ✓ |
| Create pipeline · Run build · dev secrets · dev config | | ✓ | ✓ | ✓ | ✓ |
| Create deployment · Deploy to dev · change tools · delete a deployment | | | ✓ | ✓ | ✓ |
| Promote to prod · prod secrets · prod config · delete an application | | | | ✓ | ✓ |
| give roles | | | developer, viewer | maintainer, developer, viewer | all |
| create spaces / entities · edit templates · register locations · post announcements | | | | (entity managers: spaces) | ✓ |

## The same roles, in every tool (kept by access sync)

| Tool | developer | maintainer | manager | owner |
|---|---|---|---|---|
| GitHub | push (PR only) on CI repos | maintain on CI repos, push on gitops | + code owner of `apps/prod` | org owner |
| ArgoCD | view + sync **dev** | + delete apps | + sync **prod**, create/update | admin |
| SonarQube | browse + source | + administer | + administer | sonar-administrators |
| Infisical | through Backstage only (dev secrets) | | prod secrets | admin |

## The stock policy in one paragraph

Everyone signed in can **read**. Running templates is allowed to members of any space (developer and up) and
platform-team — the template's first step then checks the *chosen* space. Editing templates, registering or
deleting catalog locations/entities (an SSRF risk: a location makes the backend fetch any URL) and posting
announcements are **platform-team only**. Entities labelled `everesto.live/platform-only` (e.g. the platform
handbook with private addresses) are invisible to everyone else — in the catalog, search and TechDocs.

## Adding a new action — checklist

1. Decide the minimum role (table above). Write it in the route's comment.
2. Check it **in the backend route** — `caller(req)` / `member(req, repo)` in `everestoInsights.ts` give you the
   user and their roles in the app's space (role sets in `everestoRoles.ts`). Never only hide the button.
3. If it changes a tool, prefer writing git (reviewable) over calling the tool's API.
4. Add a test next to the module (`*.test.ts`), including a "wrong role is refused" case.
