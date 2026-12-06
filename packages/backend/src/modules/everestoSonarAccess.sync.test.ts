import { ConfigReader } from '@backstage/config';
import { fakeNet } from './everestoFakeNet.test';
import { syncSonarAccess, syncSonarTokens } from './everestoSonarAccess';
import * as actions from './everestoActions';
import type { Space } from './everestoAccess';

function mockLazy(path: string, overrides: Record<string, unknown>) {
  return new Proxy({}, { get: (_t, k: string) => (k in overrides ? overrides[k] : jest.requireActual(path)[k]) });
}
jest.mock('./everestoActions', () => mockLazy('./everestoActions', { githubToken: jest.fn(async () => 'tok'), sonarProvision: jest.fn(async () => undefined) }));

const config = new ConfigReader({ sonarqube: { baseUrl: 'https://sonar.test', apiKey: 'k' } });
const S = 'https://sonar.test';
const space: Space = {
  name: 'orchid', ciRepos: ['agency-backend'], gitopsRepos: [], viewers: ['viewer1'],
  members: { managers: ['mgr'], maintainers: [], developers: ['dev1', 'newbie'] } as any,
  sonarProjects: ['agency-backend', 'missing-app'], sonarRepos: [{ repo: 'agency-backend', key: 'agency-backend' }, { repo: 'python-backend', key: 'python-backend' }, { repo: 'locked', key: 'locked' }],
};
const users = { users: [
  { id: 'u1', login: 'mgr-gh', externalProvider: 'github', externalLogin: 'Mgr' },
  { id: 'u2', login: 'dev1', externalProvider: 'github', externalLogin: 'dev1' },
  { id: 'u3', login: 'jacer7', externalProvider: 'github', externalLogin: 'jacer7' },
  { id: 'u4', login: 'oldie', externalProvider: 'github', externalLogin: 'oldie' },
  { id: 'u9', login: 'admin', externalProvider: 'sonarqube' },
] };

const routes = () => [
  { url: `${S}/api/v2/users-management/users`, body: users },
  { url: `${S}/api/users/current`, body: { login: 'backstage-bot' } },
  // groups: developers + admins exist, the rest are created
  { method: 'GET', url: /authorizations\/groups\?q=orchid-developers/, body: { groups: [{ id: 'g-dev', name: 'orchid-developers' }] } },
  { method: 'GET', url: /authorizations\/groups\?q=sonar-administrators/, body: { groups: [{ id: 'g-adm', name: 'sonar-administrators' }] } },
  { method: 'GET', url: /authorizations\/groups\?q=/, body: { groups: [] } },
  { method: 'GET', url: /group-memberships\?groupId=g-dev/, body: { groupMemberships: [{ id: 'm1', userId: 'u4' }, { id: 'm2', userId: 'u2' }, { id: 'm3', userId: 'u9x' }] } },
  { method: 'GET', url: /group-memberships\?groupId=g-adm/, body: { groupMemberships: [{ id: 'm9', userId: 'u4' }, { id: 'm8', userId: 'u9' }] } },
  // projects
  { url: /projects\/search\?projects=agency-backend/, body: { components: [{ key: 'agency-backend', visibility: 'public' }] } },
  { url: /projects\/search\?projects=missing-app/, body: { components: [] } },
  { url: /projects\/search\?ps=500/, body: { components: [{ key: 'agency-backend' }, { key: 'orphan', visibility: 'public' }] } },
  { url: /permissions\/users\?projectKey=agency-backend/, body: { users: [{ login: 'backstage-bot', permissions: ['user'] }] } },
  { url: /permissions\/users\?projectKey=orphan/, body: { users: [] } },
  { url: /permissions\/groups\?projectKey=agency-backend/, body: { groups: [{ name: 'orchid-developers', permissions: ['user', 'admin'] }, { name: 'sonar-users', permissions: ['user', 'scan'] }] } },
  { url: /permissions\/groups\?projectKey=orphan/, body: { groups: [{ name: 'sonar-administrators', permissions: ['user'] }, { name: 'sonar-users', permissions: ['codeviewer'] }] } },
  { url: /permissions\/groups\?ps=100/, body: { groups: [{ name: 'sonar-users', permissions: ['provisioning'] }] } },
  { url: /settings\/values/, body: { settings: [{ key: 'projects.default.visibility', value: 'public' }] } },
  { method: 'POST', url: /group-memberships$/, status: 500 }, // one failing write → a warning, the rest goes on
  { method: '*', url: S, body: {} },
];

describe('syncSonarAccess', () => {
  it('not configured / not an admin token → a warning, nothing else', async () => {
    expect((await syncSonarAccess(new ConfigReader({}), [space], false, [])).warnings).toEqual(['SonarQube: not configured — skipped']);
    fakeNet([{ url: 'users-management', status: 401 }]);
    expect((await syncSonarAccess(config, [space], false, [])).warnings[0]).toMatch(/cannot list users \(HTTP 401\)/);
  });
  it('dry run: plans groups, members, admins, permissions and the global settings', async () => {
    const net = fakeNet(routes());
    const out = await syncSonarAccess(config, [space], true, ['jacer7']);
    expect(out.actions).toEqual(expect.arrayContaining([
      'SonarQube: add jacer7 to sonar-administrators (owner)',
      'SonarQube: remove oldie from sonar-administrators (no longer in platform-team)',
      'SonarQube: create group orchid-viewers',
      'SonarQube: add mgr to orchid-managers',
      'SonarQube: remove oldie from orchid-developers',
      'SonarQube: make agency-backend private',
      'SonarQube: agency-backend: give orchid-maintainers admin',
      'SonarQube: agency-backend: take admin from orchid-developers',
      'SonarQube: agency-backend: take user from sonar-users',
      'SonarQube: take "Create Projects" from sonar-users (Backstage creates projects)',
      'SonarQube: new projects private by default',
      'SonarQube: make orphan private (no DevOps Space → owner only)',
      'SonarQube: orphan: give backstage-bot Browse (Backstage reads its measures)',
      'SonarQube: orphan: give sonar-administrators codeviewer (owner sees everything)',
      'SonarQube: orphan: take codeviewer from sonar-users (no DevOps Space)',
    ]));
    expect(out.warnings).toEqual(expect.arrayContaining([
      'SonarQube: newbie (orchid-developers) — after their first SonarQube login',
      'SonarQube: orchid-developers has a non-GitHub account — remove it by hand if unwanted',
      'SonarQube: project missing-app (orchid) does not exist yet — created by its first CI run',
    ]));
    expect(net.calls.filter(c => c.method !== 'GET')).toHaveLength(0);
  });
  it('apply: writes, and a failed write becomes a warning', async () => {
    const net = fakeNet(routes());
    const out = await syncSonarAccess(config, [space], false, ['jacer7']);
    expect(out.warnings).toEqual(expect.arrayContaining(['SonarQube: add jacer7 to sonar-administrators (owner) failed (HTTP 500)']));
    expect(net.sent('POST', '/api/projects/update_visibility').map(c => c.body)).toEqual([{ project: 'agency-backend', visibility: 'private' }, { project: 'orphan', visibility: 'private' }]);
    expect(net.sent('DELETE', 'group-memberships/m1')).toHaveLength(1);
  });
  it('warns when the token owner is unknown, nobody used GitHub login, or projects cannot be listed', async () => {
    fakeNet([{ url: 'users-management', body: { users: [] } }, { url: 'users/current', status: 401 }, { url: /projects\/search\?ps=500/, status: 500 }, { url: /authorizations\/groups/, body: { groups: [] } }, { method: '*', url: S, body: {} }]);
    const out = await syncSonarAccess(config, [], false, []);
    expect(out.warnings).toEqual([
      'SonarQube: cannot tell which user the token belongs to — Backstage may not read private projects',
      expect.stringMatching(/nobody has logged in with GitHub yet/),
      'SonarQube: cannot list projects (HTTP 500)',
    ]);
  });
});

describe('syncSonarTokens', () => {
  it('gives every app with SonarQube on its SONAR_TOKEN (missing only), reports what it cannot check', async () => {
    fakeNet([
      { url: '/repos/Everesto-Inc/agency-backend/actions/secrets/SONAR_TOKEN', body: {} },
      { url: '/repos/Everesto-Inc/locked/actions/secrets/SONAR_TOKEN', status: 403 },
    ]);
    const dry = await syncSonarTokens(config, [space], true);
    expect(dry).toEqual({ actions: ['SonarQube: python-backend has no SONAR_TOKEN (CI skips the analysis) → new analysis token for project python-backend'], warnings: ['SonarQube: cannot check SONAR_TOKEN of locked (HTTP 403)'] });
    expect(actions.sonarProvision).not.toHaveBeenCalled();
    (actions.sonarProvision as jest.Mock).mockRejectedValueOnce(new Error('sonar down'));
    const out = await syncSonarTokens(config, [space], false);
    expect(actions.sonarProvision).toHaveBeenCalledWith(config, 'Everesto-Inc', 'python-backend', 'python-backend');
    expect(out.warnings).toContain('SonarQube: token for python-backend failed: Error: sonar down');
    expect(await syncSonarTokens(new ConfigReader({}), [space], false)).toEqual({ actions: [], warnings: [] });
  });
});
