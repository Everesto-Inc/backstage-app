/** GitHub access sync (apply), reading spaces from the catalog, and the Config tab (plain env in git). */
import { ConfigReader } from '@backstage/config';
import { fakeNet, ghCommitRoutes, ghFile } from './everestoFakeNet.test';
import { readSpaces, syncGithubAccess, type Space } from './everestoAccess';
import { configList, configSet } from './everestoConfigEnv';
import * as manage from './everestoManage';

function mockLazy(path: string, overrides: Record<string, unknown>) {
  return new Proxy({}, { get: (_t, k: string) => (k in overrides ? overrides[k] : jest.requireActual(path)[k]) });
}
jest.mock('./everestoActions', () => mockLazy('./everestoActions', { githubToken: jest.fn(async () => 'tok') }));
jest.mock('./everestoManage', () => mockLazy('./everestoManage', { appInfo: jest.fn(async () => ({ project: 'orchid', info: '' })) }));

const GH = 'https://api.github.com';
/** any write succeeds (reads of unknown paths stay 404, like a missing file) */
const writesOk = ['POST', 'PUT', 'PATCH', 'DELETE'].map(method => ({ method, url: GH, body: {} }));
const O = `${GH}/orgs/Everesto-Inc`;
const config = new ConfigReader({ integrations: { github: [{ host: 'github.com', apps: [{ appId: '12', clientId: 'c', clientSecret: 's', privateKey: 'k', webhookSecret: 'w' }] }] } });
const space: Space = { name: 'orchid', ciRepos: ['app'], gitopsRepos: ['app-gitops'], members: { managers: ['mgr'], maintainers: [], developers: ['alice', 'pending1', 'newbie', 'ghost'] } as any };

describe('syncGithubAccess (apply)', () => {
  it('teams, repo permissions, members (add / invite / pending / unknown / remove), rulesets, CODEOWNERS, platform-team, ArgoCD roles', async () => {
    const net = fakeNet([
      { url: `${O}/members?per_page=100&page=1`, body: [{ login: 'alice' }, { login: 'mgr' }, { login: 'jacer7' }] },
      { url: `${O}/invitations?per_page=100`, body: [{ login: 'Pending1' }, {}] },
      { method: 'GET', url: /teams\/orchid-maintainers$/, status: 404, once: true },
      { method: 'GET', url: /teams\/(orchid-[a-z]+|platform-team)$/, body: (r: any) => ({ id: r.url.length }) },
      { method: 'GET', url: /teams\/orchid-developers\/repos/, body: [{ name: 'app', role_name: 'read' }] },
      { method: 'GET', url: /teams\/orchid-developers\/members/, body: [{ login: 'alice' }, { login: 'Leaver' }] },
      { method: 'GET', url: /teams\/[a-z-]+\/(repos|members)/, body: [] },
      { method: 'GET', url: `${GH}/users/newbie`, body: { id: 77 } },
      { method: 'GET', url: `${GH}/repos/Everesto-Inc/app/rulesets/5`, body: { rules: [{ type: 'pull_request', parameters: { required_approving_review_count: 0 } }] } },
      { method: 'GET', url: `${GH}/repos/Everesto-Inc/app/rulesets`, body: [{ id: 5, name: 'everesto-main' }] },
      { method: 'GET', url: `${GH}/repos/Everesto-Inc/app-gitops/rulesets`, body: [] },
      { method: 'GET', url: `${GH}/repos/Everesto-Inc/app/contents/.github/CODEOWNERS`, body: ghFile('old\n') },
      { method: 'GET', url: /Platform_Ops\/contents\/platform\/argocd-config/, body: { ...ghFile('old'), sha: 'r1' } },
      ...ghCommitRoutes('app'), ...ghCommitRoutes('app-gitops'),
      { method: 'POST', url: `${O}/invitations`, status: 500 },
      ...writesOk,
    ]);
    const r = await syncGithubAccess(config, [space], false, ['jacer7', 'notamember']);
    expect(r.actions).toEqual(expect.arrayContaining([
      'create team orchid-maintainers',
      'team orchid-developers: push on app (was pull)',
      'add alice to team orchid-managers'.replace('alice', 'mgr'),
      'remove leaver from team orchid-developers (no longer developers of orchid in Backstage)',
      'update main protection of app (1 approval, code owners, stale approvals dismissed)',
      'protect main of app-gitops (PR + 1 approval, code owners, no force-push, no deletion)',
      'update .github/CODEOWNERS in app (CI + catalog → maintainers)',
      'add .github/CODEOWNERS in app-gitops (prod → managers)',
      'add jacer7 to team platform-team',
      'update ArgoCD roles (platform/argocd-config/argocd-rbac-cm.yaml) for spaces orchid',
    ]));
    expect(r.warnings).toEqual(expect.arrayContaining([
      'pending1: org invitation pending — accept it on github.com/orgs/Everesto-Inc/invitation',
      'ghost: no such GitHub user',
      expect.stringMatching(/^invite newbie to Everesto-Inc \(team orchid-developers\) → HTTP 500/),
    ]));
    expect(net.sent('PUT', /argocd-rbac-cm/)[0].body.sha).toBe('r1');
  });
  it('unreadable rulesets skip the repo; empty platform-team removes nobody', async () => {
    fakeNet([{ method: 'GET', url: /rulesets/, status: 403 }, { method: 'GET', url: /teams\/[a-z-]+$/, body: { id: 1 } }, { method: 'GET', url: /\/(members|repos)\?|invitations/, body: [] }, ...writesOk]);
    const r = await syncGithubAccess(config, [space], false, []);
    expect(r.warnings).toEqual(expect.arrayContaining(['app: cannot read rulesets (HTTP 403)', expect.stringMatching(/platform-team is empty/)]));
  });
});

describe('readSpaces', () => {
  it('builds each space from the catalog + the app registry (entity admins = managers, protected apps left out)', async () => {
    const all: Record<string, any[]> = {
      System: [{ metadata: { name: 'orchid' }, spec: { domain: 'blackbuck' } }],
      Group: [{ metadata: { name: 'orchid-developers' }, spec: { members: ['user:default/Alice'] } }, { metadata: { name: 'orchid-viewers' }, spec: { members: ['v1'] } }],
      admins: [{ metadata: { name: 'blackbuck-admins' }, spec: { members: ['user:default/Boss'] } }],
      Component: [
        { metadata: { annotations: { 'github.com/project-slug': 'Everesto-Inc/app', 'sonarqube.org/project-key': 'app' } } },
        { metadata: { annotations: { 'github.com/project-slug': 'Everesto-Inc/backstage-app', 'everesto.live/protected': 'true' } } },
      ],
      Resource: [{ metadata: { annotations: { 'github.com/project-slug': 'Everesto-Inc/app-gitops' } }, spec: { type: 'gitops' } }],
    };
    const getEntities = async (f: Record<string, string>) => (f['metadata.labels.everesto.live/role'] ? all.admins : all[f.kind] ?? []);
    const [s] = await readSpaces(getEntities, { app: 'orchid', 'backstage-app': 'orchid', 'extra-repo': 'orchid' });
    expect(s).toMatchObject({ name: 'orchid', viewers: ['v1'], sonarProjects: ['app'], sonarRepos: [{ repo: 'app', key: 'app' }], gitopsRepos: ['app-gitops'] });
    expect(s.members.developers).toEqual(['alice']);
    expect(s.members.managers).toEqual(['boss']);
    expect(s.ciRepos).toEqual(expect.arrayContaining(['app', 'extra-repo']));
    expect((await readSpaces(getEntities))[0].sonarProjects).toEqual([]);
  });
});

describe('Config tab', () => {
  const G = `${GH}/repos/Everesto-Inc/app-gitops/contents`;
  const DEP = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: app\nspec:\n  template:\n    spec:\n      containers:\n        - name: app\n          image: x\n          envFrom:\n            - secretRef: { name: app }\n';
  const DEV = ['group:default/orchid-developers'];
  it('lists and changes dev config (commit + deployment.json); prod needs a manager', async () => {
    fakeNet([{ url: `${G}/apps/dev/deployment.yaml`, body: ghFile(DEP) }]);
    expect(await configList(config, 'app', 'dev', DEV)).toEqual({ env: 'dev', vars: [], editable: true, canEdit: true });
    expect(await configList(config, 'app', 'prod', DEV)).toMatchObject({ editable: false, canEdit: false, reason: 'no prod deployment yet' });
    await expect(configList(config, 'app', 'dev', ['group:default/lotus-developers'])).rejects.toMatchObject({ status: 403 });
    const net = fakeNet([{ url: `${G}/apps/dev/deployment.yaml`, body: ghFile(DEP) }, { url: `${G}/deployment.json`, body: ghFile('{"nsKey":"app"}') }, ...ghCommitRoutes('app-gitops')]);
    const out = await configSet(config, 'app', 'dev', [{ name: 'MODE', value: 'fast' }], DEV, 'jacer7');
    expect(out).toMatchObject({ changed: true, argocdApp: 'dev-app' });
    const tree = net.sent('POST', 'git/trees')[0].body.tree;
    expect(tree[0].content).toContain('MODE');
    expect(JSON.parse(tree[1].content)).toEqual({ nsKey: 'app', config: [{ name: 'MODE', value: 'fast' }] });
    expect(await configSet(config, 'app', 'dev', [], DEV, 'x')).toEqual({ changed: false });
    await expect(configSet(config, 'app', 'prod', [], DEV, 'x')).rejects.toMatchObject({ status: 403 });
    fakeNet();
    await expect(configSet(config, 'app', 'dev', [], DEV, 'x')).rejects.toMatchObject({ status: 404 });
  });
  it('hand-edited deployments are read-only', async () => {
    const multi = `${DEP}---\n${DEP.replace('name: app\n', 'name: worker\n')}`;
    fakeNet([{ url: `${G}/apps/dev/deployment.yaml`, body: ghFile(multi) }]);
    expect((await configList(config, 'app', 'dev', DEV)).reason).toMatch(/hand-edited deployment/);
    await expect(configSet(config, 'app', 'dev', [], DEV, 'x')).rejects.toMatchObject({ status: 409 });
  });
  it('a platform deployment (Helm): shows extraEnvVars, never edits', async () => {
    fakeNet([
      { url: `${G}/deployment.json`, body: ghFile('{"platform":{"envs":["prod"],"helmValues":"apps/prod/values.yaml"}}') },
      { url: `${G}/apps/prod/values.yaml`, body: ghFile('backstage:\n  backstage:\n    extraEnvVars:\n      - name: POSTGRES_PORT\n        value: "5432"\n') },
    ]);
    expect(await configList(config, 'app', 'prod', DEV)).toMatchObject({ vars: [{ name: 'POSTGRES_PORT', value: '5432' }], editable: false, canEdit: false, reason: expect.stringMatching(/Helm chart/) });
    expect(await configList(config, 'app', 'dev', DEV)).toMatchObject({ vars: [], reason: 'no dev deployment' });
    await expect(configSet(config, 'app', 'prod', [], DEV, 'x')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/platform deployment/) });
    expect(manage.appInfo).toHaveBeenCalled();
  });
});
