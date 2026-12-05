/**
 * Grafana = the DevOps Space roles (part of the access sync, every 30 min) + dashboards from git.
 *
 *   org 1 "Main Org."  platform: provisioned dashboards (Ansible 10); platform-team = Admin (GitHub login role sync),
 *                      everyone else has role None there → sees nothing. Platform deployments (Backstage itself:
 *                      backstage-app-gitops/grafana/*.json) are imported here too, folder "platform".
 *   org <space>        one per DevOps Space, created here:
 *     datasource       "Prometheus" (uid prometheus) → prom-label-proxy → every query gets namespace=~<the space's
 *                      namespaces> forced in (namespaces = platform/tenants/<space>/*.yaml in gitops-backstage).
 *                      Free Grafana has no per-datasource permissions — the proxy is what keeps spaces apart.
 *     members          owners (platform-team) Admin · managers, maintainers Editor (Explore, scoped by the proxy)
 *                      · developers, viewers Viewer. Matched by GitHub login; someone who never logged in to Grafana
 *                      is skipped with a note and picked up on the next run.
 *     folder <space>   every <app>-gitops/grafana/*.json of the space (written by Create deployment, edited in git).
 *                      A dashboard edited in Grafana is overwritten by the next sync — change the file in git instead.
 *
 * Auth: a Grafana SERVER admin user (basic auth) — creating orgs needs it; service-account tokens are org-scoped.
 * Nothing is deleted: orgs of removed spaces and dashboards no longer in git are reported, not removed.
 */
import { createHash } from 'node:crypto';
import { Config } from '@backstage/config';
import type { Space } from './everestoAccess';
import { gh } from './everestoActions';
import { OWNER, readFile } from './everestoManage';
import { PLATFORM_REPO } from './everestoTenants';
import { appNamespaces } from './everestoYaml';
import { when } from './everestoCommon';
import { deployMeta } from './everestoDeployMeta';

// Container-to-container on the tools VM's compose network (Ansible 04), never leaves the VM: no TLS there.
export const PROXY_URL = 'http://prom-label-proxy:8080'; // NOSONAR typescript:S5332 — internal compose network
export const DS_UID = 'prometheus';
const MANAGED_TAG = 'backstage';
type Role = 'Admin' | 'Editor' | 'Viewer';
type Report = { actions: string[]; warnings: string[] };

// ---------- pure ----------

/** Who gets which role in the space's org (GitHub logins, lowercase). Highest role wins. */
export function orgRoles(space: Space, owners: string[]): Record<string, Role> {
  const out: Record<string, Role> = {};
  const set = (logins: string[] | undefined, role: Role) => {
    const rank = { Viewer: 0, Editor: 1, Admin: 2 };
    for (const l of logins ?? []) {
      const k = l.toLowerCase();
      if (!out[k] || rank[role] > rank[out[k]]) out[k] = role;
    }
  };
  set(space.viewers, 'Viewer');
  set(space.members.developers, 'Viewer');
  set(space.members.maintainers, 'Editor');
  set(space.members.managers, 'Editor');
  set(owners, 'Admin');
  return out;
}

/** The space org's Prometheus datasource: through the label proxy, limited to these namespaces. */
export function datasourceBody(namespaces: string[]) {
  const ns = [...new Set(namespaces)].sort((a, b) => a.localeCompare(b));
  return {
    name: 'Prometheus',
    uid: DS_UID,
    type: 'prometheus',
    access: 'proxy',
    url: PROXY_URL,
    isDefault: true,
    editable: false,
    jsonData: {
      httpMethod: 'GET', // the namespaces travel as URL parameters (prom-label-proxy -label=namespace)
      // no namespace yet → a value no namespace has: the org sees nothing instead of everything
      customQueryParameters: (ns.length ? ns : ['__none__']).map(n => `namespace=${encodeURIComponent(n)}`).join('&'),
    },
  };
}

/** Grafana uid of an app's default dashboard (max 40 characters). */
export const dashboardUid = (app: string) => `app-${app}`.slice(0, 40);

/** Short hash of a dashboard file — stored as a tag so unchanged files are not re-imported every run. */
export const contentTag = (text: string) => `git-${createHash('sha256').update(text).digest('hex').slice(0, 10)}`;

const ds = { type: 'prometheus', uid: DS_UID };
const target = (expr: string, legendFormat: string, refId = 'A') => ({ datasource: ds, expr, legendFormat, refId });
const pos = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });

/**
 * Default dashboard of one application: replicas, restarts, OOM kills, memory against the quota, CPU, network —
 * per environment (namespaces dev-<nsKey> / prod-<nsKey>). Written to <app>-gitops/grafana/dashboard.json.
 */
export function appDashboard(app: string, nsKey: string) {
  const n = 'namespace="$namespace"';
  const stat = (id: number, title: string, expr: string, x: number, unit = 'none', thresholds?: number[]) => ({
    id, type: 'stat', title, datasource: ds, gridPos: pos(x, 0, 6, 4), targets: [target(expr, title)],
    fieldConfig: {
      defaults: {
        unit,
        thresholds: { mode: 'absolute', steps: [{ color: 'green', value: null }, ...(thresholds ?? []).map((v, i) => ({ color: i ? 'red' : 'orange', value: v }))] },
      },
      overrides: [],
    },
    options: { reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false }, colorMode: 'value', graphMode: 'none', textMode: 'auto' },
  });
  const series = (id: number, title: string, targets: any[], y: number, x: number, w: number, unit: string) => ({
    id, type: 'timeseries', title, datasource: ds, gridPos: pos(x, y, w, 8), targets,
    fieldConfig: { defaults: { unit, custom: { fillOpacity: 10, lineWidth: 1 } }, overrides: [] },
    options: { legend: { displayMode: 'list', placement: 'bottom' }, tooltip: { mode: 'multi' } },
  });
  return {
    uid: dashboardUid(app),
    title: app,
    description: `${app} — generated by Backstage (Create deployment). Edit this file in ${app}-gitops/grafana/, not in Grafana: the next sync overwrites changes made here.`,
    tags: ['everesto', 'app'],
    timezone: 'browser',
    schemaVersion: 39,
    refresh: '1m',
    time: { from: 'now-6h', to: 'now' },
    templating: {
      list: [{
        name: 'namespace', label: 'Environment', type: 'query', datasource: ds,
        query: { query: `label_values(kube_namespace_status_phase{namespace=~"(dev|prod)-${nsKey}"}, namespace)`, refId: 'ns' },
        definition: `label_values(kube_namespace_status_phase{namespace=~"(dev|prod)-${nsKey}"}, namespace)`,
        // no `regex`: the query already returns only this app's namespaces — and a regex capture group would become
        // the VALUE ("dev" instead of "dev-agency" → every panel empty)
        refresh: 1, sort: 1, includeAll: false, multi: false,
      }],
    },
    panels: [
      stat(1, 'Ready replicas', `sum(kube_deployment_status_replicas_available{${n}})`, 0),
      stat(2, 'Wanted replicas', `sum(kube_deployment_spec_replicas{${n}})`, 6),
      stat(3, 'Restarts · 24 h', `sum(increase(kube_pod_container_status_restarts_total{${n}}[24h])) or vector(0)`, 12, 'none', [1, 5]),
      stat(4, 'OOM kills · 24 h', `sum(increase(container_oom_events_total{${n}}[24h])) or vector(0)`, 18, 'none', [1, 1]),
      series(5, 'Memory · per pod (quota = red line)', [
        target(`sum by (pod) (container_memory_working_set_bytes{${n}})`, '{{pod}}'),
        target(`sum(kube_resourcequota{${n}, resource="limits.memory", type="hard"})`, 'quota (namespace)', 'B'),
      ], 4, 0, 12, 'bytes'),
      series(6, 'CPU · per pod (cores)', [target(`sum by (pod) (rate(container_cpu_usage_seconds_total{${n}}[5m]))`, '{{pod}}')], 4, 12, 12, 'short'),
      series(7, 'Network', [
        target(`sum(rate(container_network_receive_bytes_total{${n}}[5m]))`, 'in'),
        target(`sum(rate(container_network_transmit_bytes_total{${n}}[5m]))`, 'out', 'B'),
      ], 12, 0, 24, 'Bps'),
    ],
  };
}

/** Pure: namespaces of a space = every namespace in its tenant files (platform-controlled, not the app's own repo). */
export function spaceNamespaces(texts: string[]): string[] {
  return [...new Set(texts.flatMap(t => appNamespaces(t)))].sort((a, b) => a.localeCompare(b));
}

// ---------- Grafana HTTP API ----------

export function grafanaApi(config: Config) {
  const baseUrl = config.getOptionalString('grafana.baseUrl')?.replace(/\/$/, '');
  const user = config.getOptionalString('grafana.username');
  const password = config.getOptionalString('grafana.password');
  if (!baseUrl || !user || !password) throw new Error('grafana.baseUrl / username / password not configured');
  const auth = `Basic ${Buffer.from([user, password].join(':')).toString('base64')}`;
  const call = async (method: string, path: string, body?: unknown, orgId?: number) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: auth,
        ...(orgId ? { 'x-grafana-org-id': String(orgId) } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = text; }
    return { status: res.status, ok: res.ok, json };
  };
  return { baseUrl, user, call };
}

/** Org id of a space (undefined = not created yet). */
export async function orgIdOf(config: Config, space: string): Promise<number | undefined> {
  const r = await grafanaApi(config).call('GET', `/api/orgs/name/${encodeURIComponent(space)}`);
  return r.ok ? Number(r.json?.id) : undefined;
}

/** Dashboard files of an app's gitops repo: grafana/*.json → [path, text]. */
async function dashboardFiles(token: string, gitops: string): Promise<[string, string][]> {
  const dir = await gh(token, 'GET', `/repos/${OWNER}/${gitops}/contents/grafana?ref=main`);
  if (!dir.ok || !Array.isArray(dir.json)) return [];
  const out: [string, string][] = [];
  for (const f of dir.json) {
    if (f.type !== 'file' || !String(f.name).endsWith('.json')) continue;
    const text = await readFile(token, gitops, f.path);
    if (text) out.push([f.path, text]);
  }
  return out;
}

/** Tenant files of a space in gitops-backstage (platform/tenants/<space>/<app>.yaml). */
async function tenantTexts(token: string, space: string): Promise<string[]> {
  const dir = await gh(token, 'GET', `/repos/${OWNER}/${PLATFORM_REPO}/contents/platform/tenants/${space}?ref=main`);
  if (!dir.ok || !Array.isArray(dir.json)) return [];
  const files = (dir.json).filter(f => f.type === 'file' && /\.ya?ml$/.test(f.name) && f.name !== 'appproject.yaml');
  return (await Promise.all(files.map(f => readFile(token, PLATFORM_REPO, f.path)))).filter((t): t is string => !!t);
}

type Call = ReturnType<typeof grafanaApi>['call'];
type GrafanaUser = { id: number; login: string; orgId: number };
type SyncCtx = {
  config: Config;
  token: string;
  call: Call;
  out: Report;
  act: (what: string, fn: () => Promise<{ ok: boolean; status: number; json?: any }>) => Promise<{ ok: boolean; status: number; json?: any } | undefined>;
  byLogin: Map<string, GrafanaUser>;
  homeSet: Set<string>;
  botLogin: string;
  owners: string[];
};

/** Platform org (org 1): platform-team only. Platform deployments' dashboards are imported here. */
export const PLATFORM_ORG = 1;
type DashboardTarget = Pick<Space, 'name' | 'gitopsRepos'>;

/** The space's org id — created when missing (its creator, the bot, becomes its Admin). undefined = dry run or failed. */
async function ensureOrg(ctx: SyncCtx, space: Space): Promise<number | undefined> {
  const orgId = await orgIdOf(ctx.config, space.name);
  if (orgId) return orgId;
  const r = await ctx.act(`create org ${space.name}`, () => ctx.call('POST', '/api/orgs', { name: space.name }));
  return r?.ok ? Number(r.json?.orgId) : undefined;
}

/** The org's Prometheus datasource, limited to the space's namespaces. */
async function syncDatasource(ctx: SyncCtx, space: Space, orgId: number) {
  const want = datasourceBody(spaceNamespaces(await tenantTexts(ctx.token, space.name)));
  const have = await ctx.call('GET', `/api/datasources/uid/${DS_UID}`, undefined, orgId);
  if (!have.ok) {
    await ctx.act(`${space.name}: add Prometheus datasource (${want.jsonData.customQueryParameters})`, () => ctx.call('POST', '/api/datasources', want, orgId));
  } else if (have.json?.url !== want.url || have.json?.jsonData?.customQueryParameters !== want.jsonData.customQueryParameters) {
    await ctx.act(`${space.name}: datasource namespaces → ${want.jsonData.customQueryParameters}`, () => ctx.call('PUT', `/api/datasources/uid/${DS_UID}`, { ...want, id: have.json.id }, orgId));
  }
}

/** One member's role in the org (added, or role changed); lands them on their space instead of the empty platform org. */
async function syncOrgMember(ctx: SyncCtx, space: Space, orgId: number, u: GrafanaUser, login: string, role: string, c?: { userId: number; role: string }) {
  if (!c) await ctx.act(`${space.name}: add ${login} as ${role}`, () => ctx.call('POST', `/api/orgs/${orgId}/users`, { loginOrEmail: u.login, role }));
  else if (c.role !== role) await ctx.act(`${space.name}: ${login} ${c.role} → ${role}`, () => ctx.call('PATCH', `/api/orgs/${orgId}/users/${c.userId}`, { role }));
  if (role !== 'Admin' && u.orgId === 1 && !ctx.homeSet.has(login)) {
    ctx.homeSet.add(login);
    await ctx.act(`${login}: home org → ${space.name}`, () => ctx.call('POST', `/api/users/${u.id}/using/${orgId}`));
  }
}

/** Members and roles of the org = the space's members (+ owners); others removed (never the bot). */
async function syncOrgMembers(ctx: SyncCtx, space: Space, orgId: number) {
  const roles = orgRoles(space, ctx.owners);
  const mem = await ctx.call('GET', `/api/orgs/${orgId}/users`);
  const current = new Map<string, { userId: number; role: string }>(
    ((mem.json ?? []) as any[]).map(m => [String(m.login).toLowerCase(), { userId: m.userId, role: m.role }]));
  const notYet: string[] = [];
  for (const [login, role] of Object.entries(roles)) {
    const u = ctx.byLogin.get(login);
    if (u) await syncOrgMember(ctx, space, orgId, u, login, role, current.get(login));
    else notYet.push(login);
  }
  if (notYet.length && ctx.byLogin.size > 1) ctx.out.warnings.push(`Grafana: ${notYet.join(', ')} (${space.name}) — after their first Grafana login`);
  for (const [login, c] of current) {
    if (login === ctx.botLogin || roles[login]) continue;
    await ctx.act(`${space.name}: remove ${login} (no longer in the space)`, () => ctx.call('DELETE', `/api/orgs/${orgId}/users/${c.userId}`));
  }
}

/** One dashboard file of a gitops repo → imported into the space's folder (skipped when its content tag is current). */
async function importDashboard(ctx: SyncCtx, space: DashboardTarget, orgId: number, gitops: string, path: string, text: string) {
  let dash: any;
  try { dash = JSON.parse(text); } catch { ctx.out.warnings.push(`Grafana: ${gitops}/${path} is not valid JSON — skipped`); return; }
  const app = gitops.replace(/-gitops$/, '');
  const uid = String(dash.uid || dashboardUid(app)).slice(0, 40);
  const tag = contentTag(text);
  const cur = await ctx.call('GET', `/api/dashboards/uid/${encodeURIComponent(uid)}`, undefined, orgId);
  if (cur.ok && (cur.json?.dashboard?.tags ?? []).includes(tag)) return; // unchanged since last import
  const tags = [...new Set([...(dash.tags ?? []).filter((t: string) => !t.startsWith('git-')), MANAGED_TAG, tag])];
  await ctx.act(`${space.name}: ${cur.ok ? 'update' : 'import'} dashboard ${uid} from ${gitops}/${path}`, () => ctx.call('POST', '/api/dashboards/db', {
    dashboard: { ...dash, id: null, uid, tags },
    folderUid: space.name,
    overwrite: true,
    message: `from ${OWNER}/${gitops}/${path} (Backstage sync)`,
  }, orgId));
}

/** The space's folder + every grafana/*.json of its gitops repos. */
async function syncDashboards(ctx: SyncCtx, space: DashboardTarget, orgId: number) {
  const folder = await ctx.call('GET', `/api/folders/${encodeURIComponent(space.name)}`, undefined, orgId);
  if (!folder.ok) await ctx.act(`${space.name}: create folder ${space.name}`, () => ctx.call('POST', '/api/folders', { uid: space.name, title: space.name }, orgId));
  for (const gitops of space.gitopsRepos) {
    for (const [path, text] of await dashboardFiles(ctx.token, gitops)) await importDashboard(ctx, space, orgId, gitops, path, text);
  }
}

/** platformGitops: gitops repos of platform deployments (Backstage itself) → dashboards into org 1, folder "platform". */
export async function syncGrafana(config: Config, token: string, spaces: Space[], dryRun: boolean, owners: string[],
  platformGitops: string[] = []): Promise<Report> {
  const out: Report = { actions: [], warnings: [] };
  let api: ReturnType<typeof grafanaApi>;
  try { api = grafanaApi(config); } catch { out.warnings.push('Grafana: not configured — skipped'); return out; }
  const { call } = api;
  const act: SyncCtx['act'] = async (what, fn) => {
    out.actions.push(`Grafana: ${what}`);
    if (dryRun) return undefined;
    const r = await fn();
    if (!r.ok) out.warnings.push(`Grafana: ${what} failed (HTTP ${r.status}${when(r.json?.message, ': ', r.json?.message)})`);
    return r;
  };

  const me = await call('GET', '/api/user');
  if (!me.ok) { out.warnings.push(`Grafana: cannot sign in (HTTP ${me.status}) — check grafana.username / password`); return out; }
  const botLogin = String(me.json?.login ?? api.user).toLowerCase();

  // Grafana users by login (GitHub login = Grafana login for "Sign in with GitHub")
  const users = await call('GET', '/api/users?perpage=1000');
  if (!users.ok) { out.warnings.push(`Grafana: cannot list users (HTTP ${users.status}) — is the user a Grafana server admin?`); return out; }
  const byLogin = new Map<string, GrafanaUser>(
    ((users.json ?? []) as any[]).map(u => [String(u.login).toLowerCase(), { id: u.id, login: u.login, orgId: u.orgId }]));
  const ctx: SyncCtx = { config, token, call, out, act, byLogin, homeSet: new Set<string>(), botLogin, owners };

  for (const space of spaces) {
    const orgId = await ensureOrg(ctx, space);
    if (!orgId) continue; // dry run, or failed (warned)
    await syncDatasource(ctx, space, orgId);
    await syncOrgMembers(ctx, space, orgId);
    await syncDashboards(ctx, space, orgId);
  }

  if (platformGitops.length) await syncDashboards(ctx, { name: 'platform', gitopsRepos: platformGitops }, PLATFORM_ORG);

  // orgs of spaces that no longer exist: reported, never deleted
  const orgs = await call('GET', '/api/orgs?perpage=1000');
  const names = new Set(spaces.map(s => s.name));
  for (const o of (orgs.json ?? []) as any[]) {
    if (o.id !== 1 && !names.has(o.name)) out.warnings.push(`Grafana: org ${o.name} has no DevOps Space any more — delete it by hand if unwanted`);
  }
  return out;
}

/** Monitoring tab: every dashboard of the app (grafana/*.json), in its space's org, and whether it is imported yet. */
export async function dashboardLink(config: Config, token: string, space: string, app: string) {
  const { baseUrl, call } = grafanaApi(config);
  const files = await dashboardFiles(token, `${app}-gitops`);
  const orgId = (await deployMeta(token, app, space)).platform ? PLATFORM_ORG : await orgIdOf(config, space);
  const dashboards = [];
  for (const [path, text] of files) {
    let uid = dashboardUid(app);
    let title = path;
    try { const d = JSON.parse(text); uid = String(d.uid || uid).slice(0, 40); title = String(d.title || path); } catch { /* invalid JSON: reported by the sync */ }
    const imported = orgId ? (await call('GET', `/api/dashboards/uid/${encodeURIComponent(uid)}`, undefined, orgId)).ok : false;
    dashboards.push({ path, uid, title, imported, url: orgId ? `${baseUrl}/d/${encodeURIComponent(uid)}/?orgId=${orgId}` : `${baseUrl}/` });
  }
  // the standard health dashboard first, then the app's own ones
  dashboards.sort((a, b) => Number(b.path.endsWith('/dashboard.json')) - Number(a.path.endsWith('/dashboard.json')) || a.path.localeCompare(b.path));
  return { inGit: files.length > 0, orgId: orgId ?? null, dashboards };
}

/** Pure: a dashboard file path a user may name (grafana/<name>.json, no sub-folders, no "..") */
export const DASHBOARD_PATH = /^grafana\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.json$/;

/**
 * Delete one dashboard: the file in <app>-gitops (commit) AND the dashboard in the space's Grafana org — otherwise the
 * sync (which never deletes) would leave it in Grafana. Returns what was done.
 */
export async function deleteDashboard(config: Config, token: string, space: string, app: string, path: string,
  commitFn: (repo: string, message: string, files: { path: string; content: string | null }[]) => Promise<unknown>) {
  const gitops = `${app}-gitops`;
  const text = await readFile(token, gitops, path);
  if (text === undefined) return { deleted: false, reason: `${gitops}/${path} does not exist` };
  let uid = dashboardUid(app);
  try { uid = String(JSON.parse(text).uid || uid).slice(0, 40); } catch { /* invalid JSON: still delete the file */ }
  await commitFn(gitops, `Grafana: delete ${path}`, [{ path, content: null }]);
  const done = [`removed ${gitops}/${path}`];
  const orgId = (await deployMeta(token, app, space)).platform ? PLATFORM_ORG : await orgIdOf(config, space).catch(() => undefined);
  if (orgId) {
    const r = await grafanaApi(config).call('DELETE', `/api/dashboards/uid/${encodeURIComponent(uid)}`, undefined, orgId);
    done.push(r.ok || r.status === 404 ? `removed dashboard ${uid} from Grafana org ${space}` : `Grafana: could not remove ${uid} (HTTP ${r.status}) — delete it there by hand`);
  }
  return { deleted: true, done };
}

/** grafana/README.md of every gitops repo: how dashboards as code work here. */
export function grafanaReadme(app: string, space: string) {
  return `# Grafana dashboards of ${app}

Every \`*.json\` file in this folder is a Grafana dashboard. Backstage imports it into Grafana org **${space}**
(folder ${space}) — only members of the DevOps Space ${space} see it, and its data is limited to this space's
namespaces. Shown in Backstage: deployment → **Monitoring** tab.

| File | What |
|---|---|
| \`dashboard.json\` | standard health dashboard, generated by Backstage: replicas, restarts, OOM kills, memory vs quota, CPU, network (dev / prod picker) |
| \`<anything>.json\` | your own dashboards (business metrics from the app's \`/metrics\`, LLM cost, …) |

## Add or change a dashboard

1. Build it in Grafana (org ${space}), then **Share → Export → Save to file** (or edit the JSON here directly).
2. Put the file here — keep a stable \`uid\` (max 40 characters) and the datasource \`{"type": "prometheus", "uid": "prometheus"}\`.
3. Commit (pull request). The access sync imports it within 30 min (or Backstage → space → Members → **Sync now**).

Changes made only in Grafana are **overwritten** by the next sync — git is the source of truth.

## What data is available

- Kubernetes: \`container_*\` (CPU, memory, network, OOM kills per pod), \`kube_*\` (replicas, restarts, quota).
- The app's own metrics: pods annotated \`prometheus.io/scrape: "true"\` (+ \`prometheus.io/port\`, \`prometheus.io/path\`).
- Every query is limited to this space's namespaces (\`dev-…\` / \`prod-…\`) — filter with \`namespace="$namespace"\`.
- Not available yet: pod logs (not shipped to Loki).
`;
}
