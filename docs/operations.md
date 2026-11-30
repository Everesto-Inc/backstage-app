# Operations runbook

Symptom → likely cause → fix. All cluster commands run on the control-plane (`ssho control-plane`) and are
**read-only** unless the row says otherwise. Deletes in the cluster are never done by hand.

## Health at a glance

```bash
sudo kubectl -n prod-backstage get pods                       # 1/1 Running
sudo kubectl -n prod-backstage logs deploy/backstage --since=15m | grep -iE "error|warn" | tail -40
sudo kubectl -n argocd get application prod-backstage platform-tenants -o wide   # Synced / Healthy
curl -s -o /dev/null -w '%{http_code}\n' https://backstage.everesto.live         # 200
```

## Common problems

| Symptom | Likely cause | Fix |
|---|---|---|
| "unable to resolve user identity" at sign-in | the GitHub username is not a `User` in `platform/org.yaml` | add them as a member of a space (flow 6), or add the user to `org.yaml` |
| A user lost their space right after a change | catalog not refreshed yet (~1–2 min) | wait; the members flow waits for the catalog itself |
| Pod `CrashLoopBackOff`, log mentions Postgres / TLS | DB host, password or CA changed | check Infisical `backstage/prod` values; `POSTGRES_CA` must match the server's CA |
| `too many connections` | a new plugin with a big pool | keep `knexConfig.pool.max` at 1–2 per plugin (app-config.production.yaml) |
| Pod `OOMKilled` | TechDocs build of a large repo, or a burst of catalog work | limit is 1536 Mi; check `kubectl top pod`; raise only if the node allows |
| "GitHub App not configured" in an action | `GITHUB_APP_*` missing / App not installed on the repo | Infisical values + App installation (all repos of `Everesto-Inc`) |
| Create deployment says Infisical failed | identity `backstage-platform` expired or lost org admin | fix in Infisical; Create deployment created nothing (Infisical runs first) — retry |
| `platform-tenants` "synchronization tasks are not valid" | `appproject-platform.yaml` changed in git but not applied | `sudo kubectl apply -f platform/appproject-platform.yaml` (the only manual apply) |
| ArgoCD roles wrong for a space | access sync not run since the change | Backstage → Access sync card → **Preview**, then **Apply** (or wait ≤ 30 min) |
| Access sync removed nobody although someone left | `platform-team` read as empty → safety stop | check `org.yaml`; the sync never removes on an empty platform-team |
| TechDocs page "build failed" | the repo's `mkdocs.yml` / `docs/` invalid | build locally: `pip install mkdocs-techdocs-core && mkdocs build` in that repo |
| A tenant app shows in the wrong space | its `catalog-info.yaml` claims another `spec.system` | nothing to do: the catalog guard forces the registry value; fix `platform/apps.yaml` if the registry is wrong |

## Routine tasks

| Task | How |
|---|---|
| Upgrade Backstage | `yarn backstage-cli versions:bump` on a branch → `yarn tsc && yarn test` → PR → merge (CI deploys) |
| Audit exception | add it to **both** `.yarnrc.yml` (`npmAuditIgnoreAdvisories`) and `.trivyignore`, with a reason and a date |
| Add a platform-team member | add the username to `platform-team` in `everesto-catalog/platform/org.yaml` (grants ArgoCD admin, Redis UI, Sonar admin via the sync) |
| Roll back | revert the tag commit in `gitops-backstage/apps/prod/values.yaml` |
| Run locally against real tools | don't — use Guest + the local catalog; real tokens stay in Infisical |
