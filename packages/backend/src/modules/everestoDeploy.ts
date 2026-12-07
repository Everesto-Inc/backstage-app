/**
 * everesto deploy — CD for an existing CI application (maintainers / owners; delete = owners).
 *
 * Flow (decided 2026-11-14):
 *   createDeployment → 0. Redis switch on: ACL user <space>-<repo> in the shared Redis (everestoRedis) → its
 *                         REDIS_URL / REDIS_KEY_PREFIX go into Infisical with the other secrets
 *                      1. Infisical FIRST: project <space>-<repo>-gitops (one per application) with the app's secrets
 *                         in dev, identity eso-<repo> (viewer). Not connected / fails → nothing is created.
 *                      2. public repo <repo>-gitops: apps/dev (+ argocd/argocd.yaml, argocd/secret-stores.yaml)
 *                      3. catalog Resource <repo>-gitops in the app's catalog-info.yaml
 *   deploy(tag)       → commit the chosen image tag into apps/dev. CI NEVER deploys.
 *   promote           → PR in <repo>-gitops: prod tag := dev tag. First promote also creates apps/prod,
 *                       the prod secrets in Infisical <space>-<repo>-gitops (same names, CHANGE_ME values) and
 *                       argocd/argocd-prod.yaml.
 *   deleteDeployment  → deletes <repo>-gitops, catalog Resource, Infisical project <space>-<repo>-gitops + identity eso-<repo>.
 *   (Infisical projects created before 2026-11-22 are named <repo>-gitops — still found, see everestoInfisical.)
 *                       Kept: ghcr.io images, cluster secret infisical-<repo>-auth.
 * Every ArgoCD sync is MANUAL. Backstage writes git only; ArgoCD creates the cluster objects (app-of-apps).
 *
 * Split: everestoManifests (pure YAML) · everestoInfisical · everestoRunbook · everestoTenants · this file = the flows.
 */
import { DeploymentInput, NS_KEY, Env, NAME, appProject, application, deployment, devHost, externalSecret, header, ingress, kustomization, ns, secretStore, service } from './everestoManifests';
import { err, when } from './everestoCommon';
import { findInfisicalProject, findInfisicalProjectNamed, infisical, infisicalDelete, infisicalProject, infisicalSetup } from './everestoInfisical';
import { DeployMeta, deployMeta } from './everestoDeployMeta';
import { applySecretsCmd, mkdocs, runbook } from './everestoRunbook';
import { PLATFORM_FILES, PLATFORM_REPO, nsKeyFree, nsKeyOf, sizeOf, platformStore, rotateEsoLogin, tenantYaml, writeTenant } from './everestoTenants';
import { Config } from '@backstage/config';
import { component, findDoc, infisicalStore, kustomizeTag, setKustomizeTag } from './everestoYaml';
import { gh, githubToken } from './everestoActions';
import { ROLE } from './everestoRoles';
import { argoApp } from './everestoK8s';
import { OWNER, PROTECTED_SYSTEMS, allowed, isProtected, appInfo, commit, readFile } from './everestoManage';
import { isLoopV11 } from './everestoLoop';
import { REDIS_SECRET_NAMES, redisConfigured, redisProvision, redisRemove } from './everestoRedis';
import { missingRequired, readEnvTemplate } from './everestoEnvTemplate';
import { appDashboard, grafanaReadme } from './everestoGrafana';

// public API of the deployment modules (callers import from here)
export { NS_KEY, devHost, ns } from './everestoManifests';
export type { DeploymentInput } from './everestoManifests';
export { applySecretsCmd, setupCommands } from './everestoRunbook';
export type { SetupStep } from './everestoRunbook';
export { nsKeyOf, removeTenant } from './everestoTenants';
export { infisicalDelete } from './everestoInfisical';

// ---------- helpers ----------

async function requireDeployment(token: string, repo: string) {
  const gitops = `${repo}-gitops`;
  const dev = await readFile(token, gitops, 'apps/dev/kustomization.yaml');
  if (!dev) throw err(404, `${repo} has no deployment (${gitops})`);
  return { gitops, dev, prod: await readFile(token, gitops, 'apps/prod/kustomization.yaml') };
}
const tagOf = kustomizeTag;

/** Last successful main builds = images that exist in ghcr.io (CI keeps the last 5). */
export async function builds(config: Config, repo: string) {
  const token = await githubToken(config, OWNER);
  const runs = await gh(token, 'GET', `/repos/${OWNER}/${repo}/actions/runs?branch=main&status=success&per_page=20`);
  return ((runs.json?.workflow_runs ?? []) as any[])
    .filter(r => r.name === 'CI' && r.event !== 'pull_request')
    .slice(0, 5)
    .map(r => ({ tag: `sha-${String(r.head_sha).slice(0, 7)}`, at: r.created_at as string, title: r.display_title as string, url: r.html_url as string }));
}

// ---------- create ----------

/** The one-time root app that creates every tenant app from git. */
const TENANTS_BOOTSTRAP = {
  title: 'ONE-TIME platform bootstrap (owner): the root app that creates every tenant app from git — not needed again',
  cmd: `# ${PLATFORM_REPO} is private: from a checkout of ${OWNER}/${PLATFORM_REPO} on the control-plane\nsudo kubectl apply -n argocd -f platform/tenants-root.yaml`,
};

/** Checks of the Create deployment form that need no network (names, sizes, health path, Redis switch). */
function validateDeploymentInput(config: Config, d: DeploymentInput) {
  for (const x of [...d.secrets, ...d.config]) if (!NAME.test(x.name)) throw err(400, `invalid variable name ${x.name} (A-Z 0-9 _)`);
  const portOk = d.port > 0 && d.port < 65536;
  const memoryOk = d.memoryMi >= 64 && d.memoryMi <= 1024;
  const replicasOk = d.replicas >= 1 && d.replicas <= 3;
  if (!portOk || !memoryOk || !replicasOk) throw err(400, 'port 1-65535, memory 64-1024 Mi, replicas 1-3');
  if (d.healthPath && !/^\/[A-Za-z0-9/_.-]{0,100}$/.test(d.healthPath)) throw err(400, 'health path must look like /health');
  if (!d.redis) return;
  const clash = [...d.secrets, ...d.config].find(x => (REDIS_SECRET_NAMES as readonly string[]).includes(x.name));
  if (clash) throw err(400, `${clash.name} is set by the Redis switch — remove it from secrets/config`);
  if (!redisConfigured(config)) throw err(409, 'Redis is not connected to Backstage yet (REDIS_ADMIN_URL) — create the deployment without Redis, or ask the platform team');
}

type DevFilesInput = {
  repo: string; gitops: string; project: string; image: string; tag: string; nsKey: string; d: DeploymentInput;
  inf: { project: string; projectSlug: string; url: string };
};

/** Pure: the files of a new <app>-gitops repo (apps/dev, ArgoCD objects, runbook, Grafana folder). */
function devFiles({ repo, gitops, project, image, tag, nsKey, d, inf }: DevFilesInput) {
  return [
    { path: 'apps/dev/kustomization.yaml', content: kustomization(image, tag, nsKey, 'dev', d.publicUrl !== false) },
    ...(d.publicUrl === false ? [] : [{ path: 'apps/dev/ingress.yaml', content: ingress(repo) }]),
    { path: 'apps/dev/deployment.yaml', content: deployment(repo, image, project, 'dev', d) },
    { path: 'apps/dev/service.yaml', content: service(repo, d.port) },
    { path: 'apps/dev/externalsecret.yaml', content: externalSecret(repo, project, 'dev') },
    { path: 'argocd/argocd.yaml', content: `${header('argocd.yaml', gitops)}${appProject(project, [ns(nsKey, 'dev'), ns(nsKey, 'prod')])}---\n${application(repo, project, 'dev', nsKey)}` },
    { path: 'argocd/secret-stores.yaml', content: `${header('secret-stores.yaml', gitops, ['# needs secret infisical-', repo, '-auth in namespace external-secrets\n'].join(''))}${secretStore(repo, project, 'dev', inf.projectSlug, inf.url, nsKey)}` },
    { path: 'deployment.json', content: `${JSON.stringify({ nsKey, port: d.port, memoryMi: d.memoryMi, replicas: d.replicas, healthPath: d.healthPath, publicUrl: d.publicUrl !== false, redis: !!d.redis, config: d.config, secrets: d.secrets.map(s => s.name) }, null, 2)}\n` },
    { path: 'docs/index.md', content: runbook(repo, project, false, nsKey) },
    // Grafana dashboard as code: the access sync imports it into org <space> (edit it here, not in Grafana)
    // the folder always exists (README: how to add dashboards); the standard dashboard when the checkbox is on
    { path: 'grafana/README.md', content: grafanaReadme(repo, project) },
    ...(d.grafana === false ? [] : [{ path: 'grafana/dashboard.json', content: `${JSON.stringify(appDashboard(repo, nsKey), null, 2)}\n` }]),
    { path: 'mkdocs.yml', content: mkdocs(repo) },
    { path: 'README.md', content: `# ${gitops}\n\nRunbook: docs/index.md (Tech Docs tab in Backstage).\n\nCD of [${repo}](https://github.com/${OWNER}/${repo}) (project **${project}**), managed by Backstage.\n\n- **dev** (\`apps/dev\`, ns \`${ns(project, 'dev')}\`): Backstage "Deploy" sets the image tag → Sync in ArgoCD.\n- **prod** (\`apps/prod\`, ns \`${ns(project, 'prod')}\`): created by the first "Promote to prod" (PR) → Sync in ArgoCD.\n- Secrets: Infisical project \`${inf.project}\` (dev / prod), via ESO. Never in this repo.\n` },
  ];
}

/** Pure: catalog-info.yaml of the CI repo + the Resource <repo>-gitops (the CD card). */
function catalogWithGitops(info: string, c: { repo: string; gitops: string; project: string; nsKey: string; publicUrl: boolean; redisUser?: string }) {
  return `${info.trimEnd()}\n---\napiVersion: backstage.io/v1alpha1\nkind: Resource\nmetadata:\n  name: ${c.gitops}\n  description: CD of ${c.repo} — ArgoCD dev-${c.repo} (manual sync), prod via Promote\n  annotations:\n    github.com/project-slug: ${OWNER}/${c.gitops}\n    argocd/app-name: dev-${c.repo}\n    everesto.live/namespace: ${c.nsKey}\n${when(c.publicUrl, '    everesto.live/url-dev: https://', devHost(c.repo), '\n')}${when(c.redisUser, '    everesto.live/redis: ', c.redisUser, '\n')}    backstage.io/techdocs-ref: url:https://github.com/${OWNER}/${c.gitops}/tree/main\nspec:\n  type: gitops\n  owner: ${c.project}\n  system: ${c.project}\n  dependsOn: [component:default/${c.repo}]\n`;
}

/** Pure: the app's image — the catalog-info annotation, else implied by a Loop CI (it always pushes
 *  ghcr.io/everesto-inc/<repo>): repos evolve, and CI added by hand has no annotation (same rule as the catalog guard). */
export function imageOf(annotation: string | undefined, ci: string | undefined, repo: string): string | undefined {
  if (annotation) return annotation;
  return isLoopV11(ci) ? `ghcr.io/everesto-inc/${repo}` : undefined;
}

export async function createDeployment(config: Config, repo: string, d: DeploymentInput, refs: string[], who: string) {
  const token = await githubToken(config, OWNER);
  const { info, project } = await appInfo(token, repo);
  if (!allowed(refs, project, [...ROLE.CREATE])) throw err(403, `only maintainers/managers of ${project} can create deployments`);
  const image = imageOf(component(info)?.annotations['everesto.live/image'], await readFile(token, repo, '.github/workflows/ci.yml'), repo);
  if (!image) throw err(409, `${repo} builds no image — CD needs a CI application with an image`);
  validateDeploymentInput(config, d);
  // The app's .env.example declares what it needs: required variables must get a value (secret or config).
  const template = await readEnvTemplate(token, repo);
  const missing = missingRequired(template.vars, [...d.secrets, ...d.config], d.redis ? REDIS_SECRET_NAMES : []);
  if (missing.length) throw err(400, `${repo}/.env.example requires a value for: ${missing.join(', ')}`);
  const nsKey = (d.nsKey || repo.split('-')[0]).toLowerCase();
  if (!NS_KEY.test(nsKey)) throw err(400, 'namespace name: a-z 0-9 - (max 42), e.g. python');
  const gitops = `${repo}-gitops`;
  if ((await gh(token, 'GET', `/repos/${OWNER}/${gitops}`)).status !== 404) throw err(409, `${gitops} already exists — delete the deployment first`);
  if (!(await nsKeyFree(token, nsKey, repo))) throw err(409, `namespace dev-${nsKey} / prod-${nsKey} is already used or reserved — choose another short name`);
  const [last] = await builds(config, repo);
  if (!last) throw err(409, `${repo} has no successful build on main yet — no image to deploy`);

  // 0. Redis (switch): the app's ACL user — undone below if Infisical fails, so nothing is left behind
  const redis = d.redis ? await redisProvision(config, project, repo, 'dev') : undefined;

  // 1. Infisical FIRST — if this fails nothing else is created
  const inf = await infisicalSetup(config, project, repo, 'dev', [...d.secrets, ...(redis?.secrets ?? [])])
    .catch(async e => {
      if (redis) await redisRemove(config, project, repo);
      throw e;
    });
  const done = [`Infisical project ${inf.project} / dev: ${d.secrets.length} secret(s)${d.secrets.some(s => !s.value) ? ' (empty ones = CHANGE_ME, set them in Infisical)' : ''}`];
  if (redis) done.push(`Redis: user ${redis.user}, keys ${redis.prefix}* only → REDIS_URL + REDIS_KEY_PREFIX in Infisical / dev`);

  // 2. gitops repo (public: no secret values inside)
  const created = await gh(token, 'POST', `/orgs/${OWNER}/repos`, {
    name: gitops, visibility: 'public', auto_init: true, has_wiki: false, description: `CD (ArgoCD) of ${repo} — apps/dev, apps/prod`,
  });
  if (!created.ok) throw new Error(`GitHub: cannot create ${gitops} (${created.status})`);
  await gh(token, 'PUT', `/repos/${OWNER}/${gitops}/topics`, { names: [project, 'everesto', 'gitops'] });
  await gh(token, 'PATCH', `/repos/${OWNER}/${gitops}`, {
    security_and_analysis: { secret_scanning: { status: 'enabled' }, secret_scanning_push_protection: { status: 'enabled' } },
  });
  await commit(token, gitops, `CD for ${repo}: apps/dev (Backstage, by ${who})`, devFiles({ repo, gitops, project, image, tag: last.tag, nsKey, d, inf }));
  done.push(`repo ${OWNER}/${gitops} (apps/dev, image ${last.tag})${when(d.publicUrl !== false, ' — URL https://', devHost(repo), ' after Sync')}`);

  // 3. catalog: Resource <repo>-gitops next to the CI component
  await commit(token, repo, `cd: ${gitops} (Backstage, by ${who})`, [{
    path: 'catalog-info.yaml',
    content: catalogWithGitops(info, { repo, gitops, project, nsKey, publicUrl: d.publicUrl !== false, redisUser: redis?.user }),
  }]);
  done.push('catalog entry (CD card on the Pipelines page)');
  if (d.grafana !== false) done.push(`Grafana dashboard ${gitops}/grafana/dashboard.json — imported into Grafana org ${project} by the next access sync (≤ 30 min)`);

  // 4. ArgoCD objects via git (app-of-apps): login (ESO), secret store, Application <repo>-dev — no kubectl per app
  const esoSlug = await rotateEsoLogin(config, repo, who);
  await writeTenant(token, project, repo, tenantYaml(repo, project, ['dev'], inf.projectSlug, inf.url, nsKey, { memoryMi: d.memoryMi, replicas: d.replicas }), `tenants: ${project}/${repo} dev (Backstage, by ${who})`, inf.url, esoSlug);
  done.push(`ArgoCD app dev-${repo} + its secret store + login: committed to ${PLATFORM_REPO}/platform/tenants — ArgoCD creates them within ~3 min, then click Sync`);
  const commands: { title: string; cmd: string; secret?: boolean }[] = [];
  if (!(await argoApp('platform-tenants'))?.exists) commands.push(TENANTS_BOOTSTRAP);
  return { done, commands, tag: last.tag, infisicalUrl: inf.projectUrl };
}

// ---------- deploy (dev) ----------

export async function deploy(config: Config, repo: string, tag: string, refs: string[], who: string) {
  const token = await githubToken(config, OWNER);
  const { project } = await appInfo(token, repo);
  if (!allowed(refs, project, [...ROLE.CREATE])) throw err(403, `only maintainers/managers of ${project} can deploy to dev`);
  if (!(await builds(config, repo)).some(b => b.tag === tag)) throw err(400, `${tag} is not one of the last successful builds`);
  const { gitops, dev } = await requireDeployment(token, repo);
  const nsKey = await nsKeyOf(token, repo, project);
  if (tagOf(dev) === tag) throw err(409, `dev already has ${tag} — click Sync in ArgoCD if it isn't running yet`);
  const sha = await commit(token, gitops, `dev: image → ${tag} (Backstage, by ${who})`,
    [{ path: 'apps/dev/kustomization.yaml', content: setKustomizeTag(dev, tag) }]);
  return {
    from: tagOf(dev), to: tag, commit: sha, argocdApp: `dev-${repo}`,
    commands: [
      { title: `1. Sync dev-${repo} (or ArgoCD UI → Sync)`, cmd: `sudo kubectl -n argocd patch application dev-${repo} --type merge -p '{"operation":{"sync":{}}}'` },
      { title: '2. Check (after ~30 s)', cmd: `sudo kubectl -n ${ns(nsKey, 'dev')} get pods,externalsecret,secret` },
    ],
  };
}

// ---------- promote ----------

/** First promote: prod created from dev — own namespace, own secrets in Infisical prod (Redis: own user + keys). */
async function firstProdFiles(config: Config, token: string, repo: string, project: string, gitops: string, dev: string, nsKey: string) {
  // first promote: create prod from dev (own namespace, own secrets in Infisical prod)
  const meta = JSON.parse((await readFile(token, gitops, 'deployment.json')) ?? '{}');
  const devDep = (await readFile(token, gitops, 'apps/dev/deployment.yaml')) ?? '';
  const devSvc = (await readFile(token, gitops, 'apps/dev/service.yaml')) ?? '';
  const stores = (await readFile(token, gitops, 'argocd/secret-stores.yaml')) ?? '';
  const { slug, url } = infisicalStore(stores);
  if (!slug || !url) throw err(409, 'argocd/secret-stores.yaml is missing — cannot create prod');
  // Redis switch: prod gets its OWN user + keys (never the dev data)
  const redisProd = meta.redis ? await redisProvision(config, project, repo, 'prod') : undefined;
  await infisicalSetup(config, project, repo, 'prod', [...((meta.secrets ?? []) as string[]).map(n => ({ name: n })), ...(redisProd?.secrets ?? [])]);
  return [
    {
      path: 'apps/prod/kustomization.yaml',
      content: dev.replace(`namespace: ${ns(nsKey, 'dev')}`, `namespace: ${ns(nsKey, 'prod')}`).replace(', ingress.yaml', '') // prod URL: later
        .split('\n').map(l => (l.includes('newTag:') ? `${l.split('#')[0].trimEnd()}   # changed by "Promote to prod" (PR) — then Sync in ArgoCD` : l)).join('\n'),
    },
    { path: 'apps/prod/deployment.yaml', content: devDep.replaceAll('everesto.live/env: dev', 'everesto.live/env: prod').replace(`${repo}-gitops / dev`, `${repo}-gitops / prod`) },
    { path: 'apps/prod/service.yaml', content: devSvc },
    { path: 'apps/prod/externalsecret.yaml', content: externalSecret(repo, project, 'prod') },
    { path: 'argocd/argocd-prod.yaml', content: `${header('argocd-prod.yaml', gitops, '# AFTER the first promote PR is merged\n')}${secretStore(repo, project, 'prod', slug, url, nsKey)}---\n${application(repo, project, 'prod', nsKey)}` },
    { path: 'docs/index.md', content: runbook(repo, project, true, nsKey) },
  ];
}

/** Pure: what to do after the promote pull request (the first promote also sets the prod secrets). */
function promoteCommands(first: boolean, repo: string, gitops: string, nsKey: string) {
  const sync = `sudo kubectl -n argocd patch application prod-${repo} --type merge -p '{"operation":{"sync":{}}}'`;
  const check = `sudo kubectl -n ${ns(nsKey, 'prod')} get pods,externalsecret,secret`;
  const merge = { title: '1. Merge the pull request on GitHub (link above)', cmd: '# GitHub → Merge pull request' };
  if (!first) {
    return [merge, { title: `2. Sync prod-${repo} (or ArgoCD UI → Sync)`, cmd: sync }, { title: '3. Check (after ~30 s)', cmd: check }];
  }
  return [
    merge,
    { title: `2. Set the real prod secrets: Backstage → ${gitops} → Secrets → prod (they are CHANGE_ME)`, cmd: '# Backstage → Secrets tab → prod' },
    { title: `3. ArgoCD app prod-${repo} appears by itself (~3 min after this promote) → Sync — creates Deployment, Service, ExternalSecret in ${ns(nsKey, 'prod')} (the namespace + its limits come from the platform)`, cmd: sync },
    { title: '4. Check (after ~30 s)', cmd: check },
  ];
}

/** First promote: the prod store + Application <repo>-prod join the tenant file (ArgoCD creates them). */
async function addProdToTenant(token: string, project: string, repo: string, gitops: string, nsKey: string, who: string) {
  const st = (await readFile(token, gitops, 'argocd/secret-stores.yaml')) ?? '';
  const { slug = '', url = '' } = infisicalStore(st);
  if (slug && url) await writeTenant(token, project, repo, tenantYaml(repo, project, ['dev', 'prod'], slug, url, nsKey, await sizeOf(token, repo)), `tenants: ${project}/${repo} prod (Backstage, by ${who})`, url);
}

/** The promote branch from CURRENT main — an old promote branch with the same name is reset (force), never reused stale. */
async function promoteBranch(token: string, gitops: string, branch: string) {
  const head = (await gh(token, 'GET', `/repos/${OWNER}/${gitops}/git/ref/heads/main`)).json.object.sha;
  let br = await gh(token, 'POST', `/repos/${OWNER}/${gitops}/git/refs`, { ref: `refs/heads/${branch}`, sha: head });
  if (br.status === 422) br = await gh(token, 'PATCH', `/repos/${OWNER}/${gitops}/git/refs/heads/${branch}`, { sha: head, force: true });
  if (!br.ok) throw new Error(`GitHub: cannot create branch ${branch} (${br.status})`);
}

export async function promote(config: Config, repo: string, refs: string[], who: string) {
  const token = await githubToken(config, OWNER);
  const { project } = await appInfo(token, repo);
  if (!allowed(refs, project, [...ROLE.PROD])) throw err(403, `only managers of ${project} can promote to prod`);
  const { gitops, dev, prod } = await requireDeployment(token, repo);
  const devTag = tagOf(dev);
  if (!devTag) throw err(409, `${gitops}/apps/dev has no image tag yet — Deploy to dev first`);
  const nsKey = await nsKeyOf(token, repo, project);
  if (prod && tagOf(prod) === devTag) throw err(409, `prod already runs ${devTag}`);

  const files: { path: string; content: string }[] = prod
    ? [{ path: 'apps/prod/kustomization.yaml', content: setKustomizeTag(prod, devTag) }]
    : await firstProdFiles(config, token, repo, project, gitops, dev, nsKey);
  const commands = promoteCommands(!prod, repo, gitops, nsKey);
  if (!prod) await addProdToTenant(token, project, repo, gitops, nsKey, who);

  const branch = `promote-${devTag}`;
  await promoteBranch(token, gitops, branch);
  await commit(token, gitops, `prod: image → ${devTag} (promoted by ${who})`, files, branch);
  const pr = await gh(token, 'POST', `/repos/${OWNER}/${gitops}/pulls`, {
    title: `Promote ${repo} to prod: ${tagOf(prod) ?? '(new)'} → ${devTag}`, head: branch, base: 'main',
    body: `Requested in Backstage by **${who}**.\n\n${commands.map(c => ['**', c.title, '**\n```\n', c.cmd, '\n```'].join('')).join('\n\n')}`,
  });
  if (!pr.ok && pr.status !== 422) throw new Error(`GitHub: cannot open PR (${pr.status})`);
  return { url: pr.json?.html_url ?? `https://github.com/${OWNER}/${gitops}/pulls`, from: tagOf(prod), to: devTag, commands };
}

// ---------- delete deployment ----------

export async function deleteDeployment(config: Config, repo: string, refs: string[], who: string, unregister: (name: string) => Promise<void>) {
  const token = await githubToken(config, OWNER);
  const { info, project } = await appInfo(token, repo);
  if (PROTECTED_SYSTEMS.includes(project) || isProtected(info)) throw err(403, `${repo} is part of the platform (${project}) — it cannot be deleted from Backstage`);
  if (!allowed(refs, project, [...ROLE.CREATE])) throw err(403, `only maintainers/managers of ${project} can delete deployments`);
  const gitops = `${repo}-gitops`;
  const done: string[] = [];
  const docs = info.split(/\n---\n/);
  const kept = docs.filter(doc => !findDoc(doc, 'Resource', gitops)); // parsed — a comment mentioning it doesn't count
  const files: { path: string; content: string }[] = [];
  if (kept.length !== docs.length) files.push({ path: 'catalog-info.yaml', content: `${kept.join('\n---\n').trimEnd()}\n` });
  // legacy (before 2026-11-14 evening): CI had a "Deploy dev (ArgoCD)" stage + GITOPS_DEPLOY_KEY
  const ci = await readFile(token, repo, '.github/workflows/ci.yml');
  const legacy = /\n? {6}- name: Deploy dev \(ArgoCD\)\n(?: {8}.*\n?)*/;
  if (ci && legacy.test(ci)) files.push({ path: '.github/workflows/ci.yml', content: `${ci.replace(legacy, '').trimEnd()}\n` });
  if (files.length) {
    await commit(token, repo, `cd: ${gitops} removed (Backstage, by ${who})`, files);
    done.push(`${repo}: ${files.map(f => f.path).join(' + ')} updated`);
  }
  const sec = await gh(token, 'DELETE', `/repos/${OWNER}/${repo}/actions/secrets/GITOPS_DEPLOY_KEY`);
  if (sec.ok) done.push('secret GITOPS_DEPLOY_KEY');
  await unregister(gitops).then(() => done.push('catalog entry'), () => undefined);
  const del = await gh(token, 'DELETE', `/repos/${OWNER}/${gitops}`);
  if (del.ok) done.push(`GitHub repo ${OWNER}/${gitops}`);
  else if (del.status !== 404) throw new Error(`GitHub: cannot delete ${gitops} (${del.status})`);
  // ArgoCD objects: remove the tenant file → ArgoCD deletes the apps (pods), stores and login by itself
  await writeTenant(token, project, repo, null, `tenants: ${project}/${repo} removed (Backstage, by ${who})`, '')
    .then(() => done.push('ArgoCD apps, secret stores and ESO login: removed from git — ArgoCD deletes them within ~3 min'), () => undefined);
  const inf = await infisicalDelete(config, project, repo);
  done.push(...inf.done);
  const rds = await redisRemove(config, project, repo);
  done.push(...rds.done);
  return { done, warn: [...inf.warn, ...rds.warn, 'kept: the images in ghcr.io'] };
}

// ---------- new ESO login (lost / rotated) ----------

export async function newEsoLogin(config: Config, repo: string, refs: string[], who: string) {
  const token = await githubToken(config, OWNER);
  const { project } = await appInfo(token, repo);
  if (!allowed(refs, project, [...ROLE.CREATE])) throw err(403, `only maintainers/managers of ${project} can rotate ESO logins`);
  await requireDeployment(token, repo);
  const esoSlug = await rotateEsoLogin(config, repo, who);
  if (!(await readFile(token, PLATFORM_REPO, PLATFORM_FILES.store))) {
    const url = config.getString('infisical.url');
    await commit(token, PLATFORM_REPO, 'tenants: platform store for ESO logins (Backstage)', [{ path: PLATFORM_FILES.store, content: platformStore(url, esoSlug) }]);
  }
  return {
    identity: `eso-${repo}`,
    cmd: `# Rotated automatically — no command needed.
# New login stored in Infisical (platform-eso); ESO refreshes Secret infisical-${repo}-auth within 5 minutes.
# Force it now (optional): sudo kubectl -n external-secrets annotate externalsecret infisical-${repo}-auth force-sync=$(date +%s) --overwrite`,
  };
}

// ---------- secrets of a deployment (Infisical <space>-<repo>-gitops) — values are write-only ----------
// dev: developers / maintainers / owners · prod: maintainers / owners. Listing (names only): any member.

const SECRET_ROLES: Record<Env, string[]> = { dev: [...ROLE.DEV], prod: [...ROLE.PROD] }; // prod secrets: managers

async function secretsCtx(config: Config, repo: string) {
  const token = await githubToken(config, OWNER);
  const { project } = await appInfo(token, repo);
  const { api } = await infisical(config);
  const meta = await deployMeta(token, repo, project);
  const ws = meta.infisicalProject ? await findInfisicalProjectNamed(api, meta.infisicalProject) : await findInfisicalProject(api, project, repo);
  if (!ws) throw err(404, `Infisical project ${meta.infisicalProject ?? infisicalProject(project, repo)} not found — create the deployment first`);
  return { project, api, ws, nsKey: meta.nsKey, meta };
}

const refresh = (meta: DeployMeta, env: Env) => applySecretsCmd(meta.deployment, meta.nsKey, env, meta.externalSecret, meta.deployment);

/** Backstage's own secrets are never written from Backstage: one wrong value could lock everyone out of the portal. */
const PLATFORM_READ_ONLY = 'this is a platform deployment — change its secrets in Infisical directly (see its docs → Secrets)';

/** How many secrets of an environment are still CHANGE_ME (count only — for scorecards; the caller checks membership). */
export async function secretPlaceholders(config: Config, repo: string, env: Env): Promise<number> {
  const { api, ws } = await secretsCtx(config, repo);
  const r = await api('GET', `/api/v3/secrets/raw?workspaceId=${ws.id}&environment=${env}&secretPath=/`);
  if (!r.ok) throw err(502, `Infisical: cannot list secrets (${r.status})`);
  return ((r.json?.secrets ?? []) as any[]).filter(x => x.secretValue === 'CHANGE_ME').length;
}

export async function secretsList(config: Config, repo: string, env: Env, refs: string[]) {
  const { project, api, ws, meta } = await secretsCtx(config, repo);
  if (!allowed(refs, project, [...ROLE.MEMBER])) throw err(403, `only members of ${project} can see secret names`);
  if (!meta.envs.includes(env)) return { env, envs: meta.envs, canEdit: false, secrets: [], applyCmd: '', infisicalUrl: '', externalSecret: meta.externalSecret };
  const r = await api('GET', `/api/v3/secrets/raw?workspaceId=${ws.id}&environment=${env}&secretPath=/`);
  if (!r.ok) throw err(502, `Infisical: cannot list secrets (${r.status})`);
  return {
    env,
    envs: meta.envs,
    canEdit: !meta.platform && allowed(refs, project, SECRET_ROLES[env]),
    externalSecret: meta.externalSecret,
    // names + dates only — values never leave the backend
    secrets: ((r.json?.secrets ?? []) as any[]).map(s => ({ name: s.secretKey as string, updatedAt: (s.updatedAt ?? s.createdAt) as string, placeholder: s.secretValue === 'CHANGE_ME' }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    applyCmd: refresh(meta, env),
    infisicalUrl: `${config.getString('infisical.url')}/project/${ws.id}/secrets/overview`,
  };
}

export async function secretSet(config: Config, repo: string, env: Env, name: string, value: string, refs: string[]) {
  if (!NAME.test(name)) throw err(400, `invalid name ${name} (A-Z 0-9 _)`);
  if (!value) throw err(400, 'value is empty');
  const { project, api, ws, meta } = await secretsCtx(config, repo);
  if (meta.platform) throw err(409, PLATFORM_READ_ONLY);
  if (!allowed(refs, project, SECRET_ROLES[env])) throw err(403, `only ${SECRET_ROLES[env].join('/')} of ${project} can change ${env} secrets`);
  const body = { workspaceId: ws.id, environment: env, secretPath: '/', secretValue: value, type: 'shared' };
  let r = await api('PATCH', `/api/v3/secrets/raw/${encodeURIComponent(name)}`, body);
  if (!r.ok) r = await api('POST', `/api/v3/secrets/raw/${encodeURIComponent(name)}`, body); // new secret
  if (!r.ok) throw err(502, `Infisical: cannot save ${name} (${r.status})`);
  return { saved: name, env, applyCmd: refresh(meta, env) };
}

export async function secretDelete(config: Config, repo: string, env: Env, name: string, refs: string[]) {
  if (!NAME.test(name)) throw err(400, `invalid name ${name}`);
  const { project, api, ws, meta } = await secretsCtx(config, repo);
  if (meta.platform) throw err(409, PLATFORM_READ_ONLY);
  if (!allowed(refs, project, SECRET_ROLES[env])) throw err(403, `only ${SECRET_ROLES[env].join('/')} of ${project} can delete ${env} secrets`);
  const r = await api('DELETE', `/api/v3/secrets/raw/${encodeURIComponent(name)}`, { workspaceId: ws.id, environment: env, secretPath: '/', type: 'shared' });
  if (!r.ok) throw err(502, `Infisical: cannot delete ${name} (${r.status})`);
  return { deleted: name, env, applyCmd: refresh(meta, env) };
}
