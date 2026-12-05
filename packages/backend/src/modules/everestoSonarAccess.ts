/**
 * SonarQube access = the DevOps Space roles (part of the access sync, every 30 min).
 *
 *   groups      <space>-viewers / -developers / -maintainers / -managers  (created + members kept in sync)
 *   projects    every SonarQube project of the space's applications: PRIVATE, and only these groups have rights:
 *                 viewers, developers        → Browse + See source
 *                 maintainers, managers      → + Administer issues / hotspots / the project
 *               the default group sonar-users (= everyone logged in) loses its rights there → other spaces see nothing
 *   owner       platform-team members → sonar-administrators (GitHub accounts no longer in platform-team are removed;
 *               local accounts such as "admin" are never touched)
 *   no space    projects of no DevOps Space (platform, other products): private, sonar-users loses its rights →
 *               only the owner sees them; new projects are private by default; users can't create projects
 *
 * People are matched by GitHub login (SonarQube "Log in with GitHub"); someone who never logged in to SonarQube
 * yet is skipped with a note and picked up on the next run. SonarQube's own GitHub team sync must stay OFF.
 * Only the groups and projects above are touched — local accounts (admin) and platform projects are left alone.
 *
 * bot         the token's own user (backstage-bot) gets Browse on every project: a global "Administer System" does NOT
 *             let it read PRIVATE projects, and Backstage's Quality / pipeline cards read measures with that token.
 */
import { Config } from '@backstage/config';
import { gh, githubToken, sonarApi, sonarProvision } from './everestoActions';
import { OWNER } from './everestoManage';
import { ownerRemovals, type Space } from './everestoAccess';

export const SONAR_ROLES = ['viewers', 'developers', 'maintainers', 'managers'] as const;
type SonarRole = (typeof SONAR_ROLES)[number];
const READ = ['user', 'codeviewer'];
const ADMIN = [...READ, 'issueadmin', 'securityhotspotadmin', 'admin'];
export const PERMISSIONS: Record<SonarRole, string[]> = { viewers: READ, developers: READ, maintainers: ADMIN, managers: ADMIN };
const ALL_PERMS = ADMIN;

/** Pure: who belongs in which SonarQube group (GitHub logins, lowercase). Higher roles are not repeated in lower groups. */
export function desiredGroups(space: Space): Record<string, string[]> {
  const m = space.members as Record<string, string[]>;
  return Object.fromEntries(SONAR_ROLES.map(r => [`${space.name}-${r}`, [...new Set((r === 'viewers' ? space.viewers : m[r]) ?? [])].sort((a, b) => a.localeCompare(b))]));
}

/** Pure: permissions each group must have on every project of the space. */
export function desiredProjectPermissions(space: Space): Record<string, string[]> {
  return Object.fromEntries(SONAR_ROLES.map(r => [`${space.name}-${r}`, PERMISSIONS[r]]));
}

/** Pure: what to add/remove so `have` becomes `want` (group → items). */
export function diff(want: Record<string, string[]>, have: Record<string, string[]>) {
  const add: [string, string][] = [];
  const remove: [string, string][] = [];
  for (const [g, items] of Object.entries(want)) {
    for (const i of items) if (!(have[g] ?? []).includes(i)) add.push([g, i]);
    for (const i of have[g] ?? []) if (!items.includes(i)) remove.push([g, i]);
  }
  return { add, remove };
}

type Report = { actions: string[]; warnings: string[] };

type SonarApi = ReturnType<typeof sonarApi>;
type Membership = { id: string; userId: string };
type SyncCtx = {
  api: SonarApi;
  call: SonarApi['call'];
  out: Report;
  dryRun: boolean;
  act: (what: string, fn: () => Promise<{ ok: boolean; status: number }>) => Promise<void>;
  byGithub: Map<string, { id: string; login: string }>;
  botLogin?: string;
};

/** The token's own user keeps Browse on every private project (Quality tab, pipeline card). */
async function botBrowse(ctx: SyncCtx, key: string) {
  const { botLogin } = ctx;
  if (!botLogin) return;
  const r = await ctx.call('GET', `/api/permissions/users?projectKey=${encodeURIComponent(key)}&q=${encodeURIComponent(botLogin)}&ps=20`);
  const perms: string[] = ((r.json?.users ?? []) as any[]).find(u => u.login === botLogin)?.permissions ?? [];
  if (perms.includes('user')) return;
  await ctx.act(`${key}: give ${botLogin} Browse (Backstage reads its measures)`, () => ctx.api.post('/api/permissions/add_user', { projectKey: key, login: botLogin, permission: 'user' }));
}

const findGroup = async (ctx: SyncCtx, name: string) => {
  const r = await ctx.call('GET', `/api/v2/authorizations/groups?q=${encodeURIComponent(name)}&pageSize=50`);
  return ((r.json?.groups ?? []) as any[]).find(x => x.name === name)?.id as string | undefined;
};

/** The group's id — created when missing (unless `create` is false; undefined in a dry run). */
async function groupId(ctx: SyncCtx, name: string, create: boolean): Promise<string | undefined> {
  const id = await findGroup(ctx, name);
  if (id || !create) return id;
  await ctx.act(`create group ${name}`, () => ctx.call('POST', '/api/v2/authorizations/groups', { name, description: 'Managed by Backstage (DevOps Space role) — do not edit by hand' }));
  if (ctx.dryRun) return undefined;
  return findGroup(ctx, name);
}

const memberships = async (ctx: SyncCtx, id: string) =>
  ((await ctx.call('GET', `/api/v2/authorizations/group-memberships?groupId=${id}&pageSize=500`)).json?.groupMemberships ?? []) as Membership[];

const loginByUserId = (ctx: SyncCtx) => new Map([...ctx.byGithub.entries()].map(([login, u]) => [u.id, login]));

/** One managed group = exactly these GitHub logins (non-GitHub accounts are left alone, with a warning). */
async function syncMembers(ctx: SyncCtx, group: string, logins: string[]) {
  const id = await groupId(ctx, group, true);
  const want = logins.filter(l => ctx.byGithub.has(l));
  const notYet = logins.filter(l => !ctx.byGithub.has(l));
  if (notYet.length && ctx.byGithub.size) ctx.out.warnings.push(`SonarQube: ${notYet.join(', ')} (${group}) — after their first SonarQube login`);
  if (!id) {
    for (const l of want) ctx.out.actions.push(`SonarQube: add ${l} to ${group}`);
    return;
  }
  const current = await memberships(ctx, id);
  const loginOfUser = loginByUserId(ctx);
  const have = current.map(m => loginOfUser.get(m.userId) ?? `#${m.userId}`);
  const { add, remove } = diff({ [group]: want }, { [group]: have });
  for (const [, l] of add) await ctx.act(`add ${l} to ${group}`, () => ctx.call('POST', '/api/v2/authorizations/group-memberships', { groupId: id, userId: ctx.byGithub.get(l)!.id }));
  for (const [, l] of remove.filter(([, x]) => !x.startsWith('#'))) { // a non-GitHub account in a managed group: left alone (warned below)
    const m = current.find(x => loginOfUser.get(x.userId) === l)!;
    await ctx.act(`remove ${l} from ${group}`, () => ctx.call('DELETE', `/api/v2/authorizations/group-memberships/${m.id}`));
  }
  if (have.some(l => l.startsWith('#'))) ctx.out.warnings.push(`SonarQube: ${group} has a non-GitHub account — remove it by hand if unwanted`);
}

/** owner → sonar-administrators. Removes GitHub accounts no longer owners; local accounts (admin) always stay. */
async function syncAdmins(ctx: SyncCtx, owners: string[]) {
  const adminsId = await groupId(ctx, 'sonar-administrators', false);
  if (!adminsId) return;
  const current = await memberships(ctx, adminsId);
  const ids = new Set(current.map(m => m.userId));
  for (const o of owners) {
    const u = ctx.byGithub.get(o);
    if (u && !ids.has(u.id)) await ctx.act(`add ${o} to sonar-administrators (owner)`, () => ctx.call('POST', '/api/v2/authorizations/group-memberships', { groupId: adminsId, userId: u.id }));
  }
  const ghOf = loginByUserId(ctx);
  const githubAdmins = current.map(m => ghOf.get(m.userId)).filter((l): l is string => !!l); // local accounts: no GitHub login
  for (const l of ownerRemovals(githubAdmins, owners)) {
    const m = current.find(x => ghOf.get(x.userId) === l)!;
    await ctx.act(`remove ${l} from sonar-administrators (no longer in platform-team)`, () => ctx.call('DELETE', `/api/v2/authorizations/group-memberships/${m.id}`));
  }
}

const groupPermissions = async (ctx: SyncCtx, key: string) =>
  ((await ctx.call('GET', `/api/permissions/groups?projectKey=${encodeURIComponent(key)}&ps=100`)).json?.groups ?? []) as any[];

/** One project of a space: private, Browse for the bot, group permissions = the space's roles (+ owner). */
async function syncSpaceProject(ctx: SyncCtx, space: Space, key: string) {
  const proj = await ctx.call('GET', `/api/projects/search?projects=${encodeURIComponent(key)}`);
  const p = ((proj.json?.components ?? []) as any[])[0];
  if (!p) { ctx.out.warnings.push(`SonarQube: project ${key} (${space.name}) does not exist yet — created by its first CI run`); return; }
  if (p.visibility !== 'private') await ctx.act(`make ${key} private`, () => ctx.api.post('/api/projects/update_visibility', { project: key, visibility: 'private' }));
  await botBrowse(ctx, key);
  const have = Object.fromEntries((await groupPermissions(ctx, key)).map(g => [g.name, (g.permissions ?? []) as string[]]));
  // owner (sonar-administrators) always has full rights — a private project must stay visible to the platform team
  const want: Record<string, string[]> = { ...desiredProjectPermissions(space), 'sonar-administrators': ADMIN, 'sonar-users': [] };
  const { add, remove } = diff(want, have);
  for (const [g, perm] of add) await ctx.act(`${key}: give ${g} ${perm}`, () => ctx.api.post('/api/permissions/add_group', { projectKey: key, groupName: g, permission: perm }));
  for (const [g, perm] of remove.filter(([, x]) => ALL_PERMS.includes(x))) {
    await ctx.act(`${key}: take ${perm} from ${g}`, () => ctx.api.post('/api/permissions/remove_group', { projectKey: key, groupName: g, permission: perm }));
  }
}

/** A project of NO space: private, only the owner (sonar-administrators) + the bot. */
async function syncOrphanProject(ctx: SyncCtx, p: any) {
  if (p.visibility !== 'private') await ctx.act(`make ${p.key} private (no DevOps Space → owner only)`, () => ctx.api.post('/api/projects/update_visibility', { project: p.key, visibility: 'private' }));
  await botBrowse(ctx, p.key);
  const groups = await groupPermissions(ctx, p.key);
  const admins: string[] = groups.find(g => g.name === 'sonar-administrators')?.permissions ?? [];
  for (const perm of ADMIN.filter(x => !admins.includes(x))) {
    await ctx.act(`${p.key}: give sonar-administrators ${perm} (owner sees everything)`, () => ctx.api.post('/api/permissions/add_group', { projectKey: p.key, groupName: 'sonar-administrators', permission: perm }));
  }
  const su: string[] = groups.find(g => g.name === 'sonar-users')?.permissions ?? [];
  for (const perm of su.filter(x => ALL_PERMS.includes(x))) {
    await ctx.act(`${p.key}: take ${perm} from sonar-users (no DevOps Space)`, () => ctx.api.post('/api/permissions/remove_group', { projectKey: p.key, groupName: 'sonar-users', permission: perm }));
  }
}

/** Global settings: only Backstage creates projects; new projects private by default. */
async function syncGlobal(ctx: SyncCtx) {
  const glob = await ctx.call('GET', '/api/permissions/groups?ps=100');
  const usersGlobal: string[] = ((glob.json?.groups ?? []) as any[]).find(g => g.name === 'sonar-users')?.permissions ?? [];
  if (usersGlobal.includes('provisioning')) {
    await ctx.act('take "Create Projects" from sonar-users (Backstage creates projects)', () => ctx.api.post('/api/permissions/remove_group', { groupName: 'sonar-users', permission: 'provisioning' }));
  }
  const def = await ctx.call('GET', '/api/settings/values?keys=projects.default.visibility');
  const defVis = ((def.json?.settings ?? []) as any[]).find(x => x.key === 'projects.default.visibility')?.value;
  if (defVis !== 'private') {
    await ctx.act('new projects private by default', () => ctx.api.post('/api/projects/update_default_visibility', { projectVisibility: 'private' }));
  }
}

/** Users who logged in with GitHub: github login (lowercase) → SonarQube user. */
const githubUsers = (users: any[]) => new Map<string, { id: string; login: string }>(users
  .filter(u => u.externalProvider === 'github' && u.externalLogin)
  .map(u => [String(u.externalLogin).toLowerCase(), { id: u.id, login: u.login }]));

export async function syncSonarAccess(config: Config, spaces: Space[], dryRun: boolean, owners: string[]): Promise<Report> {
  const out: Report = { actions: [], warnings: [] };
  let api: SonarApi;
  try { api = sonarApi(config); } catch { out.warnings.push('SonarQube: not configured — skipped'); return out; }
  const { call } = api;
  const act: SyncCtx['act'] = async (what, fn) => {
    out.actions.push(`SonarQube: ${what}`);
    if (dryRun) return;
    const r = await fn();
    if (!r.ok) out.warnings.push(`SonarQube: ${what} failed (HTTP ${r.status})`);
  };

  const users = await call('GET', '/api/v2/users-management/users?pageSize=500&active=true');
  if (!users.ok) { out.warnings.push(`SonarQube: cannot list users (HTTP ${users.status}) — is the token an admin token?`); return out; }
  const byGithub = githubUsers((users.json?.users ?? []) as any[]);
  const me = await call('GET', '/api/users/current');
  const botLogin: string | undefined = me.ok ? me.json?.login : undefined;
  if (!botLogin) out.warnings.push('SonarQube: cannot tell which user the token belongs to — Backstage may not read private projects');
  if (!byGithub.size) out.warnings.push('SonarQube: nobody has logged in with GitHub yet (or GitHub login is not enabled) — memberships follow after the first login');
  const ctx: SyncCtx = { api, call, out, dryRun, act, byGithub, botLogin };

  await syncAdmins(ctx, owners);
  for (const space of spaces) {
    for (const [group, logins] of Object.entries(desiredGroups(space))) await syncMembers(ctx, group, logins);
    for (const key of space.sonarProjects ?? []) await syncSpaceProject(ctx, space, key);
  }
  // projects of NO space: private, only the owner — and new projects private by default
  const inSpaces = new Set(spaces.flatMap(sp => sp.sonarProjects ?? []));
  await syncGlobal(ctx);
  const all = await call('GET', '/api/projects/search?ps=500');
  if (!all.ok) out.warnings.push(`SonarQube: cannot list projects (HTTP ${all.status})`);
  for (const p of ((all.json?.components ?? []) as any[]).filter(x => !inSpaces.has(x.key))) await syncOrphanProject(ctx, p);
  return out;
}

/**
 * Every application with SonarQube ON must have the repo secret SONAR_TOKEN — without it Loop SKIPS the analysis
 * silently ("SonarQube skipped — no SONAR_TOKEN") and the Quality tab stays empty. Missing → a fresh project-only
 * analysis token is stored (the project itself is kept). The app's next CI run on main uploads the analysis.
 */
export async function syncSonarTokens(config: Config, spaces: Space[], dryRun: boolean): Promise<Report> {
  const out: Report = { actions: [], warnings: [] };
  try { sonarApi(config); } catch { return out; } // SonarQube not configured — reported by syncSonarAccess
  const token = await githubToken(config, OWNER);
  for (const space of spaces) {
    for (const { repo, key } of space.sonarRepos ?? []) {
      const sec = await gh(token, 'GET', `/repos/${OWNER}/${repo}/actions/secrets/SONAR_TOKEN`);
      if (sec.ok) continue;
      if (sec.status !== 404) { out.warnings.push(`SonarQube: cannot check SONAR_TOKEN of ${repo} (HTTP ${sec.status})`); continue; }
      out.actions.push(`SonarQube: ${repo} has no SONAR_TOKEN (CI skips the analysis) → new analysis token for project ${key}`);
      if (dryRun) continue;
      await sonarProvision(config, OWNER, repo, key).catch(e => out.warnings.push(`SonarQube: token for ${repo} failed: ${e}`));
    }
  }
  return out;
}
