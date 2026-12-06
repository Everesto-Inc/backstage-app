/**
 * HTTP routes of /api/everesto — every route through a real (test) backend: input validation, who may do what,
 * what is passed to the service modules, error mapping. The service modules (GitHub, Infisical, Grafana, cluster …)
 * are stubs here; they have their own tests.
 */
import { mockCredentials, mockServices, startTestBackend } from '@backstage/backend-test-utils';
import { createServiceFactory } from '@backstage/backend-plugin-api';
import { catalogServiceMock } from '@backstage/plugin-catalog-node/testUtils';
import { notificationService } from '@backstage/plugin-notifications-node';
import { everestoInsightsPlugin } from './everestoInsights';
import * as manage from './everestoManage';
import * as deployMod from './everestoDeploy';
import * as configEnv from './everestoConfigEnv';
import * as actions from './everestoActions';
import * as grafana from './everestoGrafana';
import * as registry from './everestoRegistry';
import * as scorecard from './everestoScorecard';
import * as pipeline from './everestoPipeline';
import * as status from './everestoStatus';
import * as meta from './everestoDeployMeta';
import * as k8s from './everestoK8s';
import * as access from './everestoAccess';
import * as sonarAccess from './everestoSonarAccess';
import * as spaces from './everestoSpaces';
import * as members from './everestoMembers';
import * as importMod from './everestoImport';
import * as envTemplateMod from './everestoEnvTemplate';
import * as topics from './everestoTopics';

// Partial mocks read the real module lazily (on first use): copying it eagerly would trip over the
// everestoManage ↔ everestoTenants import cycle while the modules are still loading.
function mockLazy(path: string, overrides: Record<string, unknown>) { // a declaration: hoisted with the jest.mock calls
  return new Proxy({}, { get: (_t, k: string) => (k in overrides ? overrides[k] : jest.requireActual(path)[k]) });
}

jest.mock('./everestoManage', () => mockLazy('./everestoManage', { appInfo: jest.fn(), commit: jest.fn(), deleteApp: jest.fn(), readFile: jest.fn(), setTools: jest.fn() }));
jest.mock('./everestoDeploy', () => ({
  builds: jest.fn(), createDeployment: jest.fn(), deleteDeployment: jest.fn(), deploy: jest.fn(), devHost: (r: string) => `${r}-dev.everesto.live`,
  newEsoLogin: jest.fn(), nsKeyOf: jest.fn(), promote: jest.fn(), secretDelete: jest.fn(), secretSet: jest.fn(), secretsList: jest.fn(), setupCommands: jest.fn(),
}));
jest.mock('./everestoConfigEnv', () => ({ configList: jest.fn(), configSet: jest.fn() }));
jest.mock('./everestoActions', () => ({ gh: jest.fn(), githubToken: jest.fn(async () => 'tok') }));
jest.mock('./everestoSonarAccess', () => ({ syncSonarAccess: jest.fn(), syncSonarTokens: jest.fn() }));
jest.mock('./everestoGrafana', () => mockLazy('./everestoGrafana', { dashboardLink: jest.fn(), deleteDashboard: jest.fn(), syncGrafana: jest.fn() }));
jest.mock('./everestoRegistry', () => ({ readRegistry: jest.fn() }));
jest.mock('./everestoScorecard', () => mockLazy('./everestoScorecard', { collectFacts: jest.fn(), scoreChecks: jest.fn(() => [{ id: 'ci', state: 'ok' }]) }));
jest.mock('./everestoPipeline', () => ({ pipelineInsights: jest.fn() }));
jest.mock('./everestoStatus', () => mockLazy('./everestoStatus', { collectEsoState: jest.fn(), probeUrl: jest.fn() }));
jest.mock('./everestoDeployMeta', () => mockLazy('./everestoDeployMeta', { deployMeta: jest.fn(), envConfigured: jest.fn() }));
jest.mock('./everestoK8s', () => ({ argoApp: jest.fn(), podLogs: jest.fn(), workloads: jest.fn() }));
jest.mock('./everestoAccess', () => mockLazy('./everestoAccess', { readSpaces: jest.fn(), syncGithubAccess: jest.fn() }));
jest.mock('./everestoSpaces', () => mockLazy('./everestoSpaces', { createSpace: jest.fn() }));
jest.mock('./everestoMembers', () => mockLazy('./everestoMembers', { addMember: jest.fn(), removeMember: jest.fn() }));
jest.mock('./everestoImport', () => ({ importRepo: jest.fn(), importableRepos: jest.fn() }));
jest.mock('./everestoEnvTemplate', () => ({ envTemplate: jest.fn() }));
jest.mock('./everestoTopics', () => ({ syncPlatformTopics: jest.fn() }));

const m = <T extends (...a: any[]) => any>(f: T) => f as unknown as jest.Mock;
const ok = (v: unknown) => jest.fn(async () => v);

// who is calling: set per test (refs = the groups the user owns)
let refs: string[] = [];
const ME = 'user:default/jacer7';
const OWNER = ['group:default/platform-team'];
const MANAGER = ['group:default/orchid-managers'];
const DEV = ['group:default/orchid-developers'];

const group = (name: string, members: string[]) => ({ apiVersion: 'backstage.io/v1alpha1', kind: 'Group', metadata: { name }, spec: { type: 'role', children: [], members } });
const entities: any[] = [
  { apiVersion: 'backstage.io/v1alpha1', kind: 'System', metadata: { name: 'orchid', title: 'Orchid', labels: { 'everesto.live/level': 'space' } }, spec: { owner: 'orchid', domain: 'blackbuck' } },
  { apiVersion: 'backstage.io/v1alpha1', kind: 'Domain', metadata: { name: 'blackbuck' }, spec: { owner: 'platform-team' } },
  { apiVersion: 'backstage.io/v1alpha1', kind: 'Component', metadata: { name: 'agency-backend', uid: 'u-ab', annotations: { 'sonarqube.org/project-key': 'agency-backend' } }, spec: { type: 'service', owner: 'orchid', system: 'orchid' } },
  { apiVersion: 'backstage.io/v1alpha1', kind: 'Resource', metadata: { name: 'agency-backend-gitops', uid: 'u-abg' }, spec: { type: 'gitops', owner: 'orchid', system: 'orchid' } },
  group('platform-team', ['jacer7']),
  group('orchid-developers', ['dev1', 'newbie']),
  group('orchid-viewers', []),
  group('orchid-managers', ['jacer7']),
];

const notifications = { send: jest.fn(async () => undefined) };
let base = '';
let backend: Awaited<ReturnType<typeof startTestBackend>>;

beforeAll(async () => {
  backend = await startTestBackend({
    features: [
      everestoInsightsPlugin,
      mockServices.rootConfig.factory({ data: { everesto: { accessSync: { enabled: true } } } }),
      mockServices.userInfo.mock({ getUserInfo: jest.fn(async () => ({ userEntityRef: ME, ownershipEntityRefs: refs })) }).factory,
      catalogServiceMock.factory({ entities }),
      createServiceFactory({ service: notificationService, deps: {}, factory: () => notifications as any }),
    ],
  });
  const addr = backend.server.address() as { port: number };
  base = `http://localhost:${addr.port}/api/everesto`;
});
afterAll(async () => backend?.stop());

beforeEach(() => {
  jest.clearAllMocks();
  refs = [ME, ...OWNER];
  m(registry.readRegistry).mockResolvedValue({ 'agency-backend': 'orchid', 'python-backend': 'orchid' });
  m(manage.appInfo).mockResolvedValue({ project: 'orchid', info: {} });
  m(access.readSpaces).mockResolvedValue([{ name: 'orchid' }]);
  m(access.syncGithubAccess).mockImplementation(async (_c: unknown, _s: unknown, dryRun: boolean) => ({ dryRun, actions: ['gh: team'], warnings: [] }));
  m(sonarAccess.syncSonarAccess).mockResolvedValue({ actions: ['sonar: group'], warnings: [] });
  m(sonarAccess.syncSonarTokens).mockResolvedValue({ actions: [], warnings: [] });
  m(grafana.syncGrafana).mockResolvedValue({ actions: [], warnings: ['grafana: slow'] });
  m(topics.syncPlatformTopics).mockResolvedValue({ actions: ['topics'], warnings: [] });
  m(meta.deployMeta).mockImplementation(async (_t: string, repo: string, project: string) => meta.parseDeployMeta(repo, project, '{"nsKey":"agency"}'));
});

const call = async (method: 'GET' | 'POST', path: string, body?: unknown, auth = true) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(auth ? { authorization: mockCredentials.user.header(ME) } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
};

describe('pipeline card data', () => {
  it('validates the repo, reads the sonar key, caches per repo + key, maps failures to 502', async () => {
    expect((await call('GET', '/pipeline/Bad_Name')).status).toBe(400);
    m(pipeline.pipelineInsights).mockResolvedValueOnce({ exists: true, n: 1 });
    expect((await call('GET', '/pipeline/agency-backend?sonar=agency-backend')).body).toEqual({ exists: true, n: 1 });
    expect(m(pipeline.pipelineInsights)).toHaveBeenLastCalledWith(expect.anything(), 'agency-backend', 'agency-backend');
    expect((await call('GET', '/pipeline/agency-backend?sonar=agency-backend')).body).toEqual({ exists: true, n: 1 }); // cache
    expect(m(pipeline.pipelineInsights)).toHaveBeenCalledTimes(1);
    m(pipeline.pipelineInsights).mockResolvedValueOnce({ exists: true }).mockRejectedValueOnce(new Error('boom'));
    await call('GET', '/pipeline/python-backend?sonar=1');
    expect(m(pipeline.pipelineInsights)).toHaveBeenLastCalledWith(expect.anything(), 'python-backend', 'python-backend');
    expect((await call('GET', '/pipeline/python-backend?sonar=0')).status).toBe(502);
  });
});

describe('application: tools, delete, build', () => {
  it('passes only known switches to setTools and needs a signed-in user', async () => {
    m(manage.setTools).mockResolvedValue({ done: ['add lint'] });
    expect((await call('POST', '/apps/agency-backend/tools', { lint: true, trivy: 'report', bogus: 1, semgrep: 'yes' })).body).toEqual({ done: ['add lint'] });
    expect(m(manage.setTools)).toHaveBeenCalledWith(expect.anything(), 'agency-backend', { lint: true, trivy: 'report' }, expect.arrayContaining(OWNER), 'jacer7');
    expect((await call('POST', '/apps/BAD/tools', {})).status).toBe(400);
  });
  it('maps a service error to its status', async () => {
    m(manage.setTools).mockRejectedValue(Object.assign(new Error('only maintainers'), { status: 403 }));
    expect(await call('POST', '/apps/agency-backend/tools', { lint: true })).toEqual({ status: 403, body: { error: 'only maintainers' } });
    m(manage.setTools).mockRejectedValue(new Error('unexpected'));
    expect((await call('POST', '/apps/agency-backend/tools', {})).status).toBe(500);
  });
  it('deletes an application only with the typed confirmation, unregisters it and notifies the managers', async () => {
    expect((await call('POST', '/apps/agency-backend/delete', { confirm: 'nope' })).status).toBe(400);
    m(manage.deleteApp).mockImplementation(async (_c: unknown, _r: string, _refs: string[], unregister: (r: string) => Promise<void>) => {
      await unregister('agency-backend').catch(() => undefined); // the in-memory test catalog has no locations
      return { done: ['repo deleted'] };
    });
    expect((await call('POST', '/apps/agency-backend/delete', { confirm: 'agency-backend' })).body).toEqual({ done: ['repo deleted'] });
    expect(notifications.send).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ title: 'agency-backend was deleted' }) }));
  });
  it('starts a build for members only and explains GitHub refusals', async () => {
    refs = [ME, 'group:default/lotus-developers'];
    expect((await call('POST', '/apps/agency-backend/build')).status).toBe(403);
    refs = [ME, ...DEV];
    m(actions.gh).mockResolvedValueOnce({ ok: true, status: 204 });
    expect((await call('POST', '/apps/agency-backend/build')).body).toEqual({ started: true, url: 'https://github.com/Everesto-Inc/agency-backend/actions' });
    m(actions.gh).mockResolvedValueOnce({ ok: false, status: 403 });
    expect((await call('POST', '/apps/agency-backend/build')).body.error).toMatch(/Actions: Read and write/);
    m(actions.gh).mockResolvedValueOnce({ ok: false, status: 500 });
    expect((await call('POST', '/apps/agency-backend/build')).status).toBe(502);
    expect((await call('POST', '/apps/BAD/build')).status).toBe(400);
  });
});

describe('deployment: create, delete, setup, cluster login, deploy, promote, builds', () => {
  it('builds the create input from the form (defaults, trimming, lower-case key) and notifies', async () => {
    m(deployMod.createDeployment).mockResolvedValue({ done: ['repo'], commands: 'secret' });
    const body = { secrets: [{ name: ' DB ', value: ' ' }, { name: '' }], config: [{ name: 'MODE', value: 'x' }], nsKey: ' AGENCY ', publicUrl: false, redis: true, grafana: false };
    expect((await call('POST', '/apps/agency-backend/deployment', body)).body.done).toEqual(['repo']);
    expect(m(deployMod.createDeployment)).toHaveBeenCalledWith(expect.anything(), 'agency-backend', {
      secrets: [{ name: 'DB', value: undefined }], config: [{ name: 'MODE', value: 'x' }], port: 8080, memoryMi: 192, replicas: 1,
      healthPath: undefined, nsKey: 'agency', publicUrl: false, redis: true, grafana: false,
    }, expect.any(Array), 'jacer7');
    expect((await call('POST', '/apps/BAD/deployment', {})).status).toBe(400);
    m(deployMod.createDeployment).mockRejectedValue(Object.assign(new Error('no'), { status: 403 }));
    expect((await call('POST', '/apps/agency-backend/deployment', {})).status).toBe(403);
  });
  it('deletes a deployment with the gitops name typed', async () => {
    expect((await call('POST', '/apps/agency-backend/deployment/delete', { confirm: 'agency-backend' })).status).toBe(400);
    m(deployMod.deleteDeployment).mockImplementation(async (_c: unknown, _r: string, _x: unknown, _w: string, unregister: (n: string) => Promise<void>) => {
      await unregister('agency-backend-gitops');
      return { done: ['gone'] };
    });
    expect((await call('POST', '/apps/agency-backend/deployment/delete', { confirm: 'agency-backend-gitops' })).body).toEqual({ done: ['gone'] });
    m(deployMod.deleteDeployment).mockRejectedValue(new Error('x'));
    expect((await call('POST', '/apps/agency-backend/deployment/delete', { confirm: 'agency-backend-gitops' })).status).toBe(500);
  });
  it('setup commands know whether prod exists', async () => {
    m(manage.readFile).mockResolvedValueOnce('kind: Kustomization');
    m(deployMod.nsKeyOf).mockResolvedValue('agency');
    m(deployMod.setupCommands).mockReturnValue([{ title: 't', cmd: 'c', env: 'once' }]);
    expect((await call('GET', '/apps/agency-backend/deployment/setup')).body.commands).toHaveLength(1);
    expect(m(deployMod.setupCommands)).toHaveBeenCalledWith('agency-backend', 'orchid', true, 'agency');
    expect((await call('GET', '/apps/BAD/deployment/setup')).status).toBe(400);
  });
  it('renews the cluster login', async () => {
    m(deployMod.newEsoLogin).mockResolvedValue({ cmd: 'kubectl …' });
    expect((await call('POST', '/apps/agency-backend/deployment/eso-login')).body).toEqual({ cmd: 'kubectl …' });
    expect((await call('POST', '/apps/BAD/deployment/eso-login')).status).toBe(400);
    m(deployMod.newEsoLogin).mockRejectedValue(Object.assign(new Error('only maintainers'), { status: 403 }));
    expect((await call('POST', '/apps/agency-backend/deployment/eso-login')).status).toBe(403);
  });
  it('deploys a valid build tag only and tells the team', async () => {
    expect((await call('POST', '/apps/agency-backend/deploy', { tag: 'latest' })).status).toBe(400);
    m(deployMod.deploy).mockResolvedValue({ from: 'sha-1111111', to: 'sha-2222222' });
    expect((await call('POST', '/apps/agency-backend/deploy', { tag: 'sha-2222222' })).body.to).toBe('sha-2222222');
    m(deployMod.deploy).mockRejectedValue(Object.assign(new Error('no'), { status: 403 }));
    expect((await call('POST', '/apps/agency-backend/deploy', { tag: 'sha-2222222' })).status).toBe(403);
  });
  it('promotes and asks the managers for approval', async () => {
    m(deployMod.promote).mockResolvedValue({ from: undefined, to: 'sha-2222222', url: 'https://github.com/pr/1' });
    expect((await call('POST', '/apps/agency-backend/promote')).body.url).toBe('https://github.com/pr/1');
    expect((await call('POST', '/apps/BAD/promote')).status).toBe(400);
    m(deployMod.promote).mockRejectedValue(Object.assign(new Error('only managers'), { status: 403 }));
    expect((await call('POST', '/apps/agency-backend/promote')).status).toBe(403);
  });
  it('lists builds and the env template', async () => {
    m(deployMod.builds).mockResolvedValue([{ tag: 'sha-1' }]);
    expect((await call('GET', '/apps/agency-backend/builds')).body).toEqual({ builds: [{ tag: 'sha-1' }] });
    m(deployMod.builds).mockRejectedValue(new Error('x'));
    expect((await call('GET', '/apps/agency-backend/builds')).status).toBe(500);
    expect((await call('GET', '/apps/BAD/builds')).status).toBe(400);
    m(envTemplateMod.envTemplate).mockResolvedValue({ secrets: ['A'] });
    expect((await call('GET', '/apps/agency-backend/env-template')).body).toEqual({ secrets: ['A'] });
    expect((await call('GET', '/apps/BAD/env-template')).status).toBe(400);
    m(envTemplateMod.envTemplate).mockRejectedValue(Object.assign(new Error('no'), { status: 404 }));
    expect((await call('GET', '/apps/agency-backend/env-template')).status).toBe(404);
  });
});

describe('secrets + config', () => {
  it('needs a valid env, and passes the value through without logging it', async () => {
    expect((await call('GET', '/apps/agency-backend/secrets?env=stage')).status).toBe(400);
    m(deployMod.secretsList).mockResolvedValue({ env: 'dev', secrets: [] });
    expect((await call('GET', '/apps/agency-backend/secrets?env=dev')).body).toEqual({ env: 'dev', secrets: [] });
    m(deployMod.secretSet).mockResolvedValue({ saved: 'DB' });
    expect((await call('POST', '/apps/agency-backend/secrets', { env: 'prod', name: 'DB', value: 'v' })).body).toEqual({ saved: 'DB' });
    expect(m(deployMod.secretSet)).toHaveBeenCalledWith(expect.anything(), 'agency-backend', 'prod', 'DB', 'v', expect.any(Array));
    await call('POST', '/apps/agency-backend/secrets', { env: 'dev', name: 'DB', value: 42 });
    expect(m(deployMod.secretSet)).toHaveBeenLastCalledWith(expect.anything(), 'agency-backend', 'dev', 'DB', '', expect.any(Array));
    expect((await call('POST', '/apps/agency-backend/secrets', { env: 'x' })).status).toBe(400);
    m(deployMod.secretDelete).mockResolvedValue({ deleted: 'DB' });
    expect((await call('POST', '/apps/agency-backend/secrets/delete', { env: 'dev', name: 'DB' })).body).toEqual({ deleted: 'DB' });
    expect((await call('POST', '/apps/agency-backend/secrets/delete', { env: 'x' })).status).toBe(400);
    m(deployMod.secretsList).mockRejectedValue(Object.assign(new Error('members only'), { status: 403 }));
    expect((await call('GET', '/apps/agency-backend/secrets?env=dev')).status).toBe(403);
    m(deployMod.secretSet).mockRejectedValue(Object.assign(new Error('x'), { status: 409 }));
    expect((await call('POST', '/apps/agency-backend/secrets', { env: 'dev', name: 'A', value: 'b' })).status).toBe(409);
    m(deployMod.secretDelete).mockRejectedValue(Object.assign(new Error('x'), { status: 409 }));
    expect((await call('POST', '/apps/agency-backend/secrets/delete', { env: 'dev', name: 'A' })).status).toBe(409);
  });
  it('config: list + change', async () => {
    expect((await call('GET', '/apps/agency-backend/config?env=x')).status).toBe(400);
    m(configEnv.configList).mockResolvedValue({ vars: [] });
    expect((await call('GET', '/apps/agency-backend/config?env=prod')).body).toEqual({ vars: [] });
    m(configEnv.configSet).mockResolvedValue({ changed: true });
    expect((await call('POST', '/apps/agency-backend/config', { env: 'dev', vars: [{ name: 'A', value: '1' }] })).body).toEqual({ changed: true });
    expect((await call('POST', '/apps/agency-backend/config', { env: 'x' })).status).toBe(400);
    m(configEnv.configList).mockRejectedValue(Object.assign(new Error('x'), { status: 403 }));
    expect((await call('GET', '/apps/agency-backend/config?env=dev')).status).toBe(403);
    m(configEnv.configSet).mockRejectedValue(Object.assign(new Error('x'), { status: 409 }));
    expect((await call('POST', '/apps/agency-backend/config', { env: 'dev', vars: [] })).status).toBe(409);
  });
});

describe('cluster views: k8s, status, logs (members only)', () => {
  beforeEach(() => {
    refs = [ME, ...DEV];
    m(k8s.argoApp).mockResolvedValue({ exists: true, sync: 'Synced', health: 'Healthy' });
    m(k8s.workloads).mockResolvedValue({ readable: true, deployments: [{ replicas: 1 }], pods: [{ phase: 'Running', ready: true, restarts: 0 }], events: [{ reason: 'BackOff', message: 'x' }] });
    m(status.collectEsoState).mockResolvedValue({ access: { ready: true }, store: { ready: true }, appSecret: { ready: true } });
    m(meta.envConfigured).mockResolvedValue(true);
  });
  it('k8s: per env of the deployment, with its own ArgoCD app + namespace', async () => {
    const r = await call('GET', '/apps/agency-backend/k8s');
    expect(r.body.clusterAccess).toBe(true);
    expect(r.body.envs.map((e: any) => e.env)).toEqual(['dev', 'prod']);
    expect(m(k8s.workloads)).toHaveBeenCalledWith('dev-agency', 'agency-backend');
    m(meta.deployMeta).mockResolvedValueOnce(meta.parseDeployMeta('backstage-app', 'backstage', JSON.stringify({ nsKey: 'backstage', platform: { envs: ['prod'], argocdApps: { prod: 'prod-backstage' }, autoSync: true } })));
    const p = await call('GET', '/apps/agency-backend/k8s');
    expect(p.body).toMatchObject({ platform: true, autoSync: true });
    expect(m(k8s.argoApp)).toHaveBeenLastCalledWith('prod-backstage');
    refs = [ME, 'group:default/lotus-developers'];
    expect((await call('GET', '/apps/agency-backend/k8s')).status).toBe(403);
    expect((await call('GET', '/apps/BAD/k8s')).status).toBe(400);
  });
  it('status chain per env (dev URL probed when public)', async () => {
    m(meta.deployMeta).mockResolvedValueOnce(meta.parseDeployMeta('agency-backend', 'orchid', '{"nsKey":"agency","publicUrl":true}'));
    m(status.probeUrl).mockResolvedValue({ host: 'agency-backend-dev.everesto.live', status: 200 });
    const r = await call('GET', '/apps/agency-backend/status');
    expect(r.body.envs[0]).toMatchObject({ env: 'dev', namespace: 'dev-agency' });
    expect(r.body.envs[0].steps.at(-1)).toMatchObject({ id: 'url', state: 'ok' });
    expect(m(status.probeUrl)).toHaveBeenCalledTimes(1);
    expect((await call('GET', '/apps/BAD/status')).status).toBe(400);
  });
  it('logs: only a valid pod of a valid env', async () => {
    expect((await call('GET', '/apps/agency-backend/k8s/logs?env=dev&pod=Bad_Pod')).status).toBe(400);
    m(k8s.podLogs).mockResolvedValueOnce('line 1').mockResolvedValueOnce(undefined);
    expect((await call('GET', '/apps/agency-backend/k8s/logs?env=dev&pod=web-1&tail=50&previous=1')).body).toEqual({ pod: 'web-1', env: 'dev', log: 'line 1' });
    expect(m(k8s.podLogs)).toHaveBeenCalledWith('dev-agency', 'agency-backend', 'web-1', 50, true);
    expect((await call('GET', '/apps/agency-backend/k8s/logs?env=dev&pod=web-2')).status).toBe(404);
  });
});

describe('scorecards + home page', () => {
  beforeEach(() => {
    m(scorecard.collectFacts).mockResolvedValue({});
  });
  it('one app (members only), fresh on demand, cached otherwise', async () => {
    refs = [ME, ...DEV];
    const a = await call('GET', '/apps/agency-backend/scorecard');
    expect(a.body).toMatchObject({ repo: 'agency-backend', space: 'orchid', kind: 'ci' });
    await call('GET', '/apps/agency-backend/scorecard');
    expect(m(scorecard.collectFacts)).toHaveBeenCalledTimes(1);
    await call('GET', '/apps/agency-backend/scorecard?fresh=1');
    expect(m(scorecard.collectFacts)).toHaveBeenCalledTimes(2);
    expect((await call('GET', '/apps/BAD/scorecard')).status).toBe(400);
  });
  it('a space: every registered app, errors per app instead of failing the page', async () => {
    m(scorecard.collectFacts).mockRejectedValueOnce(new Error('sonar down'));
    const r = await call('GET', '/spaces/orchid/scorecard');
    expect(r.body.apps.map((x: any) => x.repo)).toEqual(['agency-backend', 'python-backend']);
    expect(r.body.apps.some((x: any) => x.error === 'sonar down')).toBe(true);
    refs = [ME, 'group:default/lotus-developers'];
    expect((await call('GET', '/spaces/orchid/scorecard')).status).toBe(403);
    expect((await call('GET', '/spaces/Bad!/scorecard')).status).toBe(400);
  });
  it('my spaces: owner sees every space with a summary', async () => {
    refs = [ME, ...OWNER, ...MANAGER];
    const r = await call('GET', '/me/spaces');
    expect(r.body.owner).toBe(true);
    expect(r.body.spaces[0]).toMatchObject({ space: 'orchid', title: 'Orchid', entity: 'blackbuck', roles: ['owner', 'managers'], apps: 2 });
    refs = [ME];
    expect((await call('GET', '/me/spaces')).body).toEqual({ owner: false, spaces: [] });
  });
  it('my pull requests: review requests + my own, cached, GitHub busy = 429', async () => {
    m(actions.gh).mockResolvedValue({ ok: true, json: { items: [{ repository_url: 'https://api.github.com/repos/Everesto-Inc/loop', number: 3, title: 'x', html_url: 'u', user: { login: 'dev1' }, updated_at: 't', draft: true }] } });
    const r = await call('GET', '/me/pull-requests');
    expect(r.body.toReview[0]).toEqual({ repo: 'loop', number: 3, title: 'x', url: 'u', author: 'dev1', updatedAt: 't', draft: true });
    await call('GET', '/me/pull-requests');
    expect(m(actions.gh)).toHaveBeenCalledTimes(2); // second call from the cache
  });
});

describe('access sync', () => {
  it('platform-team only; dry run by default, Apply runs every tool and is remembered', async () => {
    refs = [ME, ...MANAGER];
    expect((await call('GET', '/access/status')).status).toBe(403);
    expect((await call('POST', '/access/sync')).status).toBe(403);
    refs = [ME, ...OWNER];
    const dry = await call('POST', '/access/sync');
    expect(dry.body.actions).toEqual(['gh: team', 'sonar: group', 'topics']);
    expect((await call('GET', '/access/status')).body.lastRun).toBeNull();
    const applied = await call('POST', '/access/sync?dryRun=0');
    expect(applied.body.warnings).toEqual(['grafana: slow']);
    expect((await call('GET', '/access/status')).body).toMatchObject({ lastRun: { trigger: 'manual', dryRun: false }, everyMinutes: 30 });
  });
  it("one tool failing doesn't stop the others", async () => {
    m(sonarAccess.syncSonarAccess).mockRejectedValue(new Error('sonar down'));
    m(sonarAccess.syncSonarTokens).mockRejectedValue(new Error('sonar down'));
    m(grafana.syncGrafana).mockRejectedValue(new Error('grafana down'));
    m(topics.syncPlatformTopics).mockRejectedValue(new Error('github down'));
    const r = await call('POST', '/access/sync');
    expect(r.body.warnings).toEqual([
      'SonarQube sync failed: Error: sonar down', 'SonarQube token check failed: Error: sonar down',
      'Grafana sync failed: Error: grafana down', 'GitHub topics sync failed: Error: github down']);
  });
});

describe('grafana dashboards', () => {
  it('lists, adds the standard one (maintainers+, once), deletes one', async () => {
    refs = [ME, ...DEV];
    m(grafana.dashboardLink).mockResolvedValue({ inGit: true, dashboards: [] });
    expect((await call('GET', '/apps/agency-backend/grafana')).body).toEqual({ inGit: true, dashboards: [] });
    expect((await call('POST', '/apps/agency-backend/grafana')).status).toBe(403);
    refs = [ME, ...MANAGER];
    m(manage.readFile).mockResolvedValueOnce(undefined);
    expect((await call('POST', '/apps/agency-backend/grafana')).status).toBe(404);
    m(manage.readFile).mockResolvedValueOnce('{}').mockResolvedValueOnce('{}');
    expect((await call('POST', '/apps/agency-backend/grafana')).status).toBe(409);
    m(manage.readFile).mockResolvedValueOnce('{}').mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    m(deployMod.nsKeyOf).mockResolvedValue('agency');
    expect((await call('POST', '/apps/agency-backend/grafana')).status).toBe(200);
    expect(m(manage.commit)).toHaveBeenCalledWith('tok', 'agency-backend-gitops', expect.stringMatching(/default dashboard/), expect.arrayContaining([expect.objectContaining({ path: 'grafana/dashboard.json' }), expect.objectContaining({ path: 'grafana/README.md' })]));
    expect((await call('POST', '/apps/agency-backend/grafana/delete', { path: '../x.json' })).status).toBe(400);
    m(grafana.deleteDashboard).mockResolvedValueOnce({ deleted: false, reason: 'missing' }).mockResolvedValueOnce({ deleted: true, done: ['x'] });
    expect((await call('POST', '/apps/agency-backend/grafana/delete', { path: 'grafana/x.json' })).status).toBe(404);
    expect((await call('POST', '/apps/agency-backend/grafana/delete', { path: 'grafana/x.json' })).body).toEqual({ deleted: true, done: ['x'] });
    refs = [ME, ...DEV];
    expect((await call('POST', '/apps/agency-backend/grafana/delete', { path: 'grafana/x.json' })).status).toBe(403);
    expect((await call('GET', '/apps/BAD/grafana')).status).toBe(400);
    expect((await call('POST', '/apps/BAD/grafana')).status).toBe(400);
  });
});

describe('members', () => {
  it('validates, checks who may give which role, adds, applies access, notifies', async () => {
    expect((await call('POST', '/spaces/orchid/members', { roles: ['developers'], username: 'bad login' })).status).toBe(400);
    expect((await call('POST', '/spaces/lotus/members', { roles: ['developers'], username: 'newbie' })).status).toBe(404);
    refs = [ME, ...DEV];
    expect((await call('POST', '/spaces/orchid/members', { roles: ['developers'], username: 'newbie' })).status).toBe(403);
    refs = [ME, ...OWNER];
    expect((await call('POST', '/spaces/orchid/members', { roles: ['developers'], username: 'newbie', email: 'not-an-email' })).status).toBe(400);
    m(members.addMember).mockResolvedValue({ done: ['added'], warn: [], user: 'newbie' });
    const r = await call('POST', '/spaces/orchid/members', { roles: ['developers'], username: '@newbie', email: 'n@x.io', displayName: 'New' });
    expect(r.body.done).toEqual(['added', 'access: gh: team', 'access: sonar: group']);
    expect(m(members.addMember)).toHaveBeenCalledWith(expect.anything(), 'orchid', ['developers'], 'newbie', 'n@x.io', 'New', 'jacer7');
    expect(notifications.send).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({ title: 'You were added to Orchid' }) }));
  });
  it('removes a role', async () => {
    m(members.removeMember).mockResolvedValue({ done: ['removed'], warn: [] });
    const r = await call('POST', '/spaces/orchid/members/remove', { role: 'viewers', username: 'ghost' });
    expect(r.body.done[0]).toBe('removed');
    expect(m(members.removeMember)).toHaveBeenCalledWith(expect.anything(), 'orchid', 'viewers', 'ghost', 'jacer7');
  });
});

describe('import + spaces', () => {
  it('import: maintainers+ list repos; the import gets access right away', async () => {
    refs = [ME, ...DEV];
    expect((await call('GET', '/spaces/orchid/importable')).status).toBe(403);
    refs = [ME, ...MANAGER];
    m(importMod.importableRepos).mockResolvedValue(['old-app']);
    expect((await call('GET', '/spaces/orchid/importable')).body).toEqual({ repos: ['old-app'] });
    m(importMod.importRepo).mockResolvedValue({ done: ['pr'], warn: [], prUrl: 'u' });
    const r = await call('POST', '/spaces/orchid/import', { repo: ' old-app ', stack: 'cobol', lint: true, trivy: 'report' });
    expect(r.body.done).toEqual(['pr', 'access: gh: team', 'access: sonar: group']);
    expect(m(importMod.importRepo)).toHaveBeenCalledWith(expect.anything(), 'orchid', expect.objectContaining({ repo: 'old-app', stack: 'python', lint: true, tests: true, trivy: 'report' }), expect.any(Array), 'jacer7');
    m(importMod.importRepo).mockRejectedValue(Object.assign(new Error('x'), { status: 409 }));
    expect((await call('POST', '/spaces/orchid/import', { repo: 'a' })).status).toBe(409);
  });
  it('spaces: suggestions hide taken names; only the owner / entity admins create', async () => {
    refs = [ME, ...DEV];
    const s = await call('GET', '/entities/blackbuck/spaces/suggest');
    expect(s.body.canCreate).toBe(false);
    expect(s.body.free).not.toContain('orchid');
    expect((await call('POST', '/entities/blackbuck/spaces', { name: 'lotus' })).status).toBe(403);
    refs = [ME, 'group:default/blackbuck-admins'];
    expect((await call('POST', '/entities/okapi/spaces', { name: 'lotus' })).status).toBe(403);
    refs = [ME, ...OWNER];
    expect((await call('POST', '/entities/okapi/spaces', { name: 'lotus' })).status).toBe(404);
    m(spaces.createSpace).mockResolvedValue({ space: 'lotus' });
    expect((await call('POST', '/entities/blackbuck/spaces', { name: ' Lotus ', description: 'd' })).body).toEqual({ space: 'lotus' });
    expect(m(spaces.createSpace)).toHaveBeenCalledWith(expect.anything(), 'blackbuck', 'lotus', 'd', expect.arrayContaining(['orchid']), 'jacer7');
  });
});
