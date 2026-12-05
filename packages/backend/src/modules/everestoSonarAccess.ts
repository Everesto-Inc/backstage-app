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

export async function syncSonarAccess(config: Config, spaces: Space[], dryRun: boolean, owners: string[]): Promise<Report> {
  const out: Report = { actions: [], warnings: [] };
  let api: ReturnType<typeof sonarApi>;
  try { api = sonarApi(config); } catch { out.warnings.push('SonarQube: not configured — skipped'); return out; }
  const { call } = api;
  const act = async (what: string, fn: () => Promise<{ ok: boolean; status: number }>) => {
    out.actions.push(`SonarQube: ${what}`);
    if (dryRun) return;
    const r = await fn();
    if (!r.ok) out.warnings.push(`SonarQube: ${what} failed (HTTP ${r.status})`);
  };

  // users who logged in with GitHub: github login (lowercase) → SonarQube user
  const users = await call('GET', '/api/v2/users-management/users?pageSize=500&active=true');
  if (!users.ok) { out.warnings.push(`SonarQube: cannot list users (HTTP ${users.status}) — is the token an admin token?`); return out; }
  const byGithub = new Map<string, { id: string; login: string }>();
  for (const u of (users.json?.users ?? []) as any[]) {
    if (u.externalProvider === 'github' && u.externalLogin) byGithub.set(String(u.externalLogin).toLowerCase(), { id: u.id, login: u.login });
  }
  // the token's own user — must keep Browse on every private project (Quality tab, pipeline card)
  const me = await call('GET', '/api/users/current');
  const botLogin: string | undefined = me.ok ? me.json?.login : undefined;
  if (!botLogin) out.warnings.push('SonarQube: cannot tell which user the token belongs to — Backstage may not read private projects');
  const botBrowse = async (key: string, perms: string[]) => {
    if (botLogin && !perms.includes('user')) {
      await act(`${key}: give ${botLogin} Browse (Backstage reads its measures)`, () => api.post('/api/permissions/add_user', { projectKey: key, login: botLogin, permission: 'user' }));
    }
  };
  const userPerms = async (key: string): Promise<string[]> => {
    if (!botLogin) return [];
    const r = await call('GET', `/api/permissions/users?projectKey=${encodeURIComponent(key)}&q=${encodeURIComponent(botLogin)}&ps=20`);
    return ((r.json?.users ?? []) as any[]).find(u => u.login === botLogin)?.permissions ?? [];
  };

  if (!byGithub.size) out.warnings.push('SonarQube: nobody has logged in with GitHub yet (or GitHub login is not enabled) — memberships follow after the first login');

  const groupId = async (name: string, create: boolean): Promise<string | undefined> => {
    const r = await call('GET', `/api/v2/authorizations/groups?q=${encodeURIComponent(name)}&pageSize=50`);
    const g = ((r.json?.groups ?? []) as any[]).find(x => x.name === name);
    if (g) return g.id;
    if (!create) return undefined;
    await act(`create group ${name}`, () => call('POST', '/api/v2/authorizations/groups', { name, description: 'Managed by Backstage (DevOps Space role) — do not edit by hand' }));
    if (dryRun) return undefined;
    const again = await call('GET', `/api/v2/authorizations/groups?q=${encodeURIComponent(name)}&pageSize=50`);
    return ((again.json?.groups ?? []) as any[]).find(x => x.name === name)?.id;
  };

  const syncMembers = async (group: string, logins: string[], create = true) => {
    const id = await groupId(group, create);
    const want = logins.filter(l => byGithub.has(l));
    const notYet = logins.filter(l => !byGithub.has(l));
    if (notYet.length && byGithub.size) out.warnings.push(`SonarQube: ${notYet.join(', ')} (${group}) — after their first SonarQube login`);
    if (!id) {
      for (const l of want) out.actions.push(`SonarQube: add ${l} to ${group}`);
      return;
    }
    const mem = await call('GET', `/api/v2/authorizations/group-memberships?groupId=${id}&pageSize=500`);
    const memberships = (mem.json?.groupMemberships ?? []) as { id: string; userId: string }[];
    const loginOfUser = new Map([...byGithub.entries()].map(([login, u]) => [u.id, login]));
    const have = memberships.map(m => loginOfUser.get(m.userId) ?? `#${m.userId}`);
    const { add, remove } = diff({ [group]: want }, { [group]: have });
    for (const [, l] of add) await act(`add ${l} to ${group}`, () => call('POST', '/api/v2/authorizations/group-memberships', { groupId: id, userId: byGithub.get(l)!.id }));
    for (const [, l] of remove) {
      if (l.startsWith('#')) continue; // a non-GitHub account in a managed group: left alone (warned below)
      const m = memberships.find(x => loginOfUser.get(x.userId) === l)!;
      await act(`remove ${l} from ${group}`, () => call('DELETE', `/api/v2/authorizations/group-memberships/${m.id}`));
    }
    if (have.some(l => l.startsWith('#'))) out.warnings.push(`SonarQube: ${group} has a non-GitHub account — remove it by hand if unwanted`);
  };

  // owner → sonar-administrators. Removes GitHub accounts no longer owners; local accounts (admin) always stay.
  const adminsId = await groupId('sonar-administrators', false);
  if (adminsId) {
    const mem = await call('GET', `/api/v2/authorizations/group-memberships?groupId=${adminsId}&pageSize=500`);
    const memberships = (mem.json?.groupMemberships ?? []) as { id: string; userId: string }[];
    const ids = new Set(memberships.map(m => m.userId));
    for (const o of owners) {
      const u = byGithub.get(o);
      if (u && !ids.has(u.id)) await act(`add ${o} to sonar-administrators (owner)`, () => call('POST', '/api/v2/authorizations/group-memberships', { groupId: adminsId, userId: u.id }));
    }
    const ghOf = new Map([...byGithub.entries()].map(([login, u]) => [u.id, login]));
    const githubAdmins = memberships.map(m => ghOf.get(m.userId)).filter((l): l is string => !!l); // local accounts: no GitHub login
    for (const l of ownerRemovals(githubAdmins, owners)) {
      const m = memberships.find(x => ghOf.get(x.userId) === l)!;
      await act(`remove ${l} from sonar-administrators (no longer in platform-team)`, () => call('DELETE', `/api/v2/authorizations/group-memberships/${m.id}`));
    }
  }

  for (const space of spaces) {
    for (const [group, logins] of Object.entries(desiredGroups(space))) await syncMembers(group, logins);

    for (const key of space.sonarProjects ?? []) {
      const proj = await call('GET', `/api/projects/search?projects=${encodeURIComponent(key)}`);
      const p = ((proj.json?.components ?? []) as any[])[0];
      if (!p) { out.warnings.push(`SonarQube: project ${key} (${space.name}) does not exist yet — created by its first CI run`); continue; }
      if (p.visibility !== 'private') await act(`make ${key} private`, () => api.post('/api/projects/update_visibility', { project: key, visibility: 'private' }));
      await botBrowse(key, await userPerms(key));
      const perms = await call('GET', `/api/permissions/groups?projectKey=${encodeURIComponent(key)}&ps=100`);
      const have = Object.fromEntries(((perms.json?.groups ?? []) as any[]).map(g => [g.name, (g.permissions ?? []) as string[]]));
      // owner (sonar-administrators) always has full rights — a private project must stay visible to the platform team
      const want: Record<string, string[]> = { ...desiredProjectPermissions(space), 'sonar-administrators': ADMIN, 'sonar-users': [] };
      const { add, remove } = diff(want, have);
      for (const [g, perm] of add) await act(`${key}: give ${g} ${perm}`, () => api.post('/api/permissions/add_group', { projectKey: key, groupName: g, permission: perm }));
      for (const [g, perm] of remove) {
        if (!ALL_PERMS.includes(perm)) continue;
        await act(`${key}: take ${perm} from ${g}`, () => api.post('/api/permissions/remove_group', { projectKey: key, groupName: g, permission: perm }));
      }
    }
  }
  // only Backstage creates projects (Create pipeline) — logged-in users may not create their own
  const glob = await call('GET', '/api/permissions/groups?ps=100');
  const usersGlobal = ((glob.json?.groups ?? []) as any[]).find(g => g.name === 'sonar-users')?.permissions ?? [];
  if ((usersGlobal as string[]).includes('provisioning')) {
    await act('take "Create Projects" from sonar-users (Backstage creates projects)', () => api.post('/api/permissions/remove_group', { groupName: 'sonar-users', permission: 'provisioning' }));
  }

  // projects of NO space: private, only the owner (sonar-administrators) — and new projects private by default
  const inSpaces = new Set(spaces.flatMap(sp => sp.sonarProjects ?? []));
  const def = await call('GET', '/api/settings/values?keys=projects.default.visibility');
  const defVis = ((def.json?.settings ?? []) as any[]).find(x => x.key === 'projects.default.visibility')?.value;
  if (defVis !== 'private') {
    await act('new projects private by default', () => api.post('/api/projects/update_default_visibility', { projectVisibility: 'private' }));
  }
  const all = await call('GET', '/api/projects/search?ps=500');
  if (!all.ok) out.warnings.push(`SonarQube: cannot list projects (HTTP ${all.status})`);
  for (const p of (all.json?.components ?? []) as any[]) {
    if (inSpaces.has(p.key)) continue;
    if (p.visibility !== 'private') await act(`make ${p.key} private (no DevOps Space → owner only)`, () => api.post('/api/projects/update_visibility', { project: p.key, visibility: 'private' }));
    await botBrowse(p.key, await userPerms(p.key));
    const perms = await call('GET', `/api/permissions/groups?projectKey=${encodeURIComponent(p.key)}&ps=100`);
    const admins = ((perms.json?.groups ?? []) as any[]).find(g => g.name === 'sonar-administrators')?.permissions ?? [];
    for (const perm of ADMIN.filter(x => !(admins as string[]).includes(x))) {
      await act(`${p.key}: give sonar-administrators ${perm} (owner sees everything)`, () => api.post('/api/permissions/add_group', { projectKey: p.key, groupName: 'sonar-administrators', permission: perm }));
    }
    const su = ((perms.json?.groups ?? []) as any[]).find(g => g.name === 'sonar-users')?.permissions ?? [];
    for (const perm of su as string[]) {
      if (!ALL_PERMS.includes(perm)) continue;
      await act(`${p.key}: take ${perm} from sonar-users (no DevOps Space)`, () => api.post('/api/permissions/remove_group', { projectKey: p.key, groupName: 'sonar-users', permission: perm }));
    }
  }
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
