import { ConfigReader } from '@backstage/config';
import { fakeNet, ghFile } from '../testUtils/fakeNet';
import { contentTag, dashboardLink, deleteDashboard, orgIdOf, syncGrafana } from './everestoGrafana';
import type { Space } from './everestoAccess';

const config = new ConfigReader({ grafana: { baseUrl: 'https://grafana.test/', username: 'backstage-bot', password: 'pw' } });
const GH = 'https://api.github.com/repos/Everesto-Inc';
const space = (over: Partial<Space> = {}): Space => ({
  name: 'orchid', ciRepos: ['agency-backend'], gitopsRepos: ['agency-backend-gitops'], viewers: ['viewer1'],
  members: { managers: ['mgr'], maintainers: ['maint'], developers: ['dev1', 'neverloggedin'] } as any, ...over,
});
const DASH = JSON.stringify({ uid: 'app-agency', title: 'Agency', tags: ['git-old', 'mine'] });
const TENANT = 'kind: Namespace\nmetadata:\n  name: dev-agency\n';

const grafanaBase = () => [
  { url: /grafana\.test\/api\/user$/, body: { login: 'backstage-bot' } },
  { url: 'grafana.test/api/users?perpage', body: [
    { id: 1, login: 'backstage-bot', orgId: 1 }, { id: 2, login: 'Mgr', orgId: 1 }, { id: 3, login: 'dev1', orgId: 1 },
    { id: 4, login: 'viewer1', orgId: 5 }, { id: 5, login: 'jacer7', orgId: 1 }, { id: 6, login: 'maint', orgId: 1 }] },
  { url: `${GH}/agency-backend-gitops/contents/grafana?ref=main`, body: [{ type: 'file', name: 'dashboard.json', path: 'grafana/dashboard.json' }, { type: 'file', name: 'README.md', path: 'grafana/README.md' }, { type: 'file', name: 'bad.json', path: 'grafana/bad.json' }] },
  { url: `${GH}/agency-backend-gitops/contents/grafana/dashboard.json`, body: ghFile(DASH) },
  { url: `${GH}/agency-backend-gitops/contents/grafana/bad.json`, body: ghFile('{oops') },
  { url: `${GH}/Platform_Ops/contents/platform/tenants/orchid?ref=main`, body: [{ type: 'file', name: 'agency-backend.yaml', path: 'platform/tenants/orchid/agency-backend.yaml' }, { type: 'file', name: 'appproject.yaml', path: 'x' }] },
  { url: `${GH}/Platform_Ops/contents/platform/tenants/orchid/agency-backend.yaml`, body: ghFile(TENANT) },
  { url: 'grafana.test/api/orgs?perpage', body: [{ id: 1, name: 'Main Org.' }, { id: 7, name: 'orchid' }, { id: 9, name: 'tulip' }] },
];

describe('syncGrafana', () => {
  it('not configured → one warning, nothing called', async () => {
    const net = fakeNet();
    expect(await syncGrafana(new ConfigReader({}), 'tok', [space()], false, [])).toEqual({ actions: [], warnings: ['Grafana: not configured — skipped'] });
    expect(net.calls).toHaveLength(0);
  });
  it('stops with a clear warning when the bot cannot sign in or list users', async () => {
    fakeNet([{ url: /api\/user$/, status: 401 }]);
    expect((await syncGrafana(config, 'tok', [space()], false, [])).warnings[0]).toMatch(/cannot sign in \(HTTP 401\)/);
    fakeNet([{ url: /api\/user$/, body: {} }, { url: 'grafana.test/api/users?perpage', status: 403 }]);
    expect((await syncGrafana(config, 'tok', [space()], false, [])).warnings[0]).toMatch(/server admin/);
  });
  it('dry run: plans the new org, changes nothing', async () => {
    const net = fakeNet([...grafanaBase()]);
    const out = await syncGrafana(config, 'tok', [space()], true, ['jacer7']);
    expect(out.actions).toEqual(['Grafana: create org orchid']);
    expect(net.calls.filter(c => c.method !== 'GET')).toHaveLength(0);
  });
  it('existing org: datasource, members (add / change / remove / home org), folder, dashboards, platform dashboards, stale orgs', async () => {
    const net = fakeNet([
      { url: 'grafana.test/api/orgs/name/orchid', body: { id: 7 } },
      { method: 'GET', url: 'grafana.test/api/datasources/uid/prometheus', body: { url: 'http://old', jsonData: {} } },
      { method: 'GET', url: 'grafana.test/api/orgs/7/users', body: [{ login: 'backstage-bot', userId: 1, role: 'Admin' }, { login: 'mgr', userId: 2, role: 'Viewer' }, { login: 'gone', userId: 8, role: 'Viewer' }, { login: 'jacer7', userId: 5, role: 'Admin' }] },
      { method: 'GET', url: 'grafana.test/api/folders/orchid', status: 404 },
      { method: 'GET', url: /dashboards\/uid\/app-agency$/, status: 404 },
      { method: 'GET', url: 'grafana.test/api/folders/platform', body: {} },
      { url: `${GH}/backstage-app-gitops/contents/grafana?ref=main`, body: [{ type: 'file', name: 'dashboard.json', path: 'grafana/dashboard.json' }] },
      { url: `${GH}/backstage-app-gitops/contents/grafana/dashboard.json`, body: ghFile('{"uid":"app-backstage-app"}') },
      { method: 'GET', url: 'grafana.test/api/dashboards/uid/app-backstage-app', body: { dashboard: { tags: [contentTag('{"uid":"app-backstage-app"}')] } } },
      ...grafanaBase(),
      { method: 'PUT', url: 'grafana.test/', status: 500, body: { message: 'boom' } },
      { method: '*', url: 'grafana.test/', body: {} },
    ]);
    const out = await syncGrafana(config, 'tok', [space()], false, ['jacer7'], ['backstage-app-gitops']);
    expect(out.actions).toEqual(expect.arrayContaining([
      expect.stringMatching(/^Grafana: orchid: datasource namespaces → /),
      'Grafana: orchid: mgr Viewer → Editor',
      'Grafana: orchid: add dev1 as Viewer',
      'Grafana: dev1: home org → orchid',
      'Grafana: orchid: add viewer1 as Viewer',
      'Grafana: orchid: add maint as Editor',
      'Grafana: orchid: remove gone (no longer in the space)',
      'Grafana: orchid: create folder orchid',
      'Grafana: orchid: import dashboard app-agency from agency-backend-gitops/grafana/dashboard.json',
    ]));
    expect(out.actions.some(a => a.includes('app-backstage-app'))).toBe(false); // unchanged since last import
    expect(out.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/datasource namespaces .* failed \(HTTP 500: boom\)/),
      'Grafana: neverloggedin (orchid) — after their first Grafana login',
      'Grafana: agency-backend-gitops/grafana/bad.json is not valid JSON — skipped',
      'Grafana: org tulip has no DevOps Space any more — delete it by hand if unwanted',
    ]));
    const imported = net.sent('POST', 'api/dashboards/db')[0].body;
    expect(imported.dashboard.tags).toEqual(['mine', 'backstage', contentTag(DASH)]);
    expect(imported.folderUid).toBe('orchid');
  });
  it('new org without datasource: creates both (apply)', async () => {
    const net = fakeNet([
      { method: 'POST', url: 'grafana.test/api/orgs', body: { orgId: 11 } },
      { method: 'GET', url: 'grafana.test/api/datasources/uid/prometheus', status: 404 },
      { method: 'GET', url: 'grafana.test/api/orgs/11/users', body: [] },
      { method: 'GET', url: 'grafana.test/api/folders/orchid', body: {} },
      ...grafanaBase(),
      { method: '*', url: 'grafana.test/', body: {} },
    ]);
    net.on({ method: 'GET', url: 'grafana.test/api/orgs/name/orchid', status: 404 });
    const out = await syncGrafana(config, 'tok', [space({ gitopsRepos: [] })], false, []);
    expect(out.actions).toEqual(expect.arrayContaining(['Grafana: create org orchid', expect.stringMatching(/add Prometheus datasource/)]));
    expect(net.sent('POST', 'api/datasources')).toHaveLength(1);
  });
});

describe('dashboardLink + deleteDashboard', () => {
  const files = [
    { url: `${GH}/agency-backend-gitops/contents/grafana?ref=main`, body: [{ type: 'file', name: 'z.json', path: 'grafana/z.json' }, { type: 'file', name: 'dashboard.json', path: 'grafana/dashboard.json' }, { type: 'dir', name: 'x', path: 'grafana/x' }] },
    { url: `${GH}/agency-backend-gitops/contents/grafana/dashboard.json`, body: ghFile(DASH) },
    { url: `${GH}/agency-backend-gitops/contents/grafana/z.json`, body: ghFile('not json') },
  ];
  it("lists the app's dashboards (standard first) with their state in the space's org", async () => {
    fakeNet([{ url: 'grafana.test/api/orgs/name/orchid', body: { id: 7 } }, { url: /dashboards\/uid\/app-agency$/, body: {} }, ...files]);
    const r = await dashboardLink(config, 'tok', 'orchid', 'agency-backend');
    expect(r).toEqual({ inGit: true, orgId: 7, dashboards: [
      { path: 'grafana/dashboard.json', uid: 'app-agency', title: 'Agency', imported: true, url: 'https://grafana.test/d/app-agency/?orgId=7' },
      { path: 'grafana/z.json', uid: 'app-agency-backend', title: 'grafana/z.json', imported: false, url: 'https://grafana.test/d/app-agency-backend/?orgId=7' },
    ] });
  });
  it('a platform deployment lives in the platform org; no org yet = not imported', async () => {
    fakeNet([{ url: `${GH}/agency-backend-gitops/contents/deployment.json`, body: ghFile('{"platform":{}}') }, ...files]);
    expect((await dashboardLink(config, 'tok', 'backstage', 'agency-backend')).orgId).toBe(1);
    fakeNet([...files]);
    const r = await dashboardLink(config, 'tok', 'orchid', 'agency-backend');
    expect([r.orgId, r.dashboards[0].imported, r.dashboards[0].url]).toEqual([null, false, 'https://grafana.test/']);
    expect(await orgIdOf(config, 'orchid')).toBeUndefined();
  });
  it('delete: file in git + dashboard in Grafana; missing file = nothing done', async () => {
    const commitFn = jest.fn(async () => undefined);
    fakeNet([...files]);
    expect(await deleteDashboard(config, 'tok', 'orchid', 'agency-backend', 'grafana/nope.json', commitFn)).toEqual({ deleted: false, reason: 'agency-backend-gitops/grafana/nope.json does not exist' });
    fakeNet([{ url: 'grafana.test/api/orgs/name/orchid', body: { id: 7 } }, { method: 'DELETE', url: /dashboards\/uid\/app-agency$/, status: 404 }, ...files]);
    expect((await deleteDashboard(config, 'tok', 'orchid', 'agency-backend', 'grafana/dashboard.json', commitFn)).done).toEqual([
      'removed agency-backend-gitops/grafana/dashboard.json', 'removed dashboard app-agency from Grafana org orchid']);
    expect(commitFn).toHaveBeenCalledWith('agency-backend-gitops', 'Grafana: delete grafana/dashboard.json', [{ path: 'grafana/dashboard.json', content: null }]);
    fakeNet([{ url: 'grafana.test/api/orgs/name/orchid', body: { id: 7 } }, { method: 'DELETE', url: 'dashboards/uid/', status: 500 }, ...files]);
    expect((await deleteDashboard(config, 'tok', 'orchid', 'agency-backend', 'grafana/z.json', commitFn)).done?.[1]).toMatch(/could not remove app-agency-backend \(HTTP 500\)/);
  });
});
