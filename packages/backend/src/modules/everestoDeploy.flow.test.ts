/**
 * The CD flows of everestoDeploy — create, deploy, promote, delete, cluster login, secrets — with the modules they
 * drive (GitHub, Infisical, Redis, tenant files) as stubs: what gets checked, in which order, and what is written.
 */
import { ConfigReader } from '@backstage/config';
import { builds, createDeployment, deleteDeployment, deploy, newEsoLogin, promote, secretDelete, secretPlaceholders, secretSet, secretsList } from './everestoDeploy';
import * as actions from './everestoActions';
import * as manage from './everestoManage';
import * as inf from './everestoInfisical';
import * as tenants from './everestoTenants';
import * as redis from './everestoRedis';
import * as envT from './everestoEnvTemplate';
import * as k8s from './everestoK8s';
import * as meta from './everestoDeployMeta';

function mockLazy(path: string, overrides: Record<string, unknown>) {
  return new Proxy({}, { get: (_t, k: string) => (k in overrides ? overrides[k] : jest.requireActual(path)[k]) });
}
jest.mock('./everestoActions', () => mockLazy('./everestoActions', { githubToken: jest.fn(async () => 'tok'), gh: jest.fn() }));
jest.mock('./everestoManage', () => mockLazy('./everestoManage', { appInfo: jest.fn(), commit: jest.fn(async () => 'c123456'), readFile: jest.fn() }));
jest.mock('./everestoInfisical', () => mockLazy('./everestoInfisical', { infisical: jest.fn(), infisicalSetup: jest.fn(), findInfisicalProject: jest.fn(), findInfisicalProjectNamed: jest.fn(), infisicalDelete: jest.fn() }));
jest.mock('./everestoTenants', () => mockLazy('./everestoTenants', { nsKeyFree: jest.fn(), nsKeyOf: jest.fn(async () => 'app'), rotateEsoLogin: jest.fn(async () => 'platform-eso'), writeTenant: jest.fn(async () => undefined), sizeOf: jest.fn(async () => ({ memoryMi: 256, replicas: 1 })) }));
jest.mock('./everestoRedis', () => mockLazy('./everestoRedis', { redisConfigured: jest.fn(() => true), redisProvision: jest.fn(), redisRemove: jest.fn(async () => ({ done: [], warn: [] })) }));
jest.mock('./everestoEnvTemplate', () => mockLazy('./everestoEnvTemplate', { readEnvTemplate: jest.fn(async () => ({ vars: [] })) }));
jest.mock('./everestoK8s', () => ({ argoApp: jest.fn() }));
jest.mock('./everestoDeployMeta', () => mockLazy('./everestoDeployMeta', { deployMeta: jest.fn() }));

const m = (f: unknown) => f as jest.Mock;
const config = new ConfigReader({ infisical: { url: 'https://inf.test' } });
const MAINT = ['group:default/orchid-maintainers'];
const MANAGER = ['group:default/orchid-managers'];
const DEV = ['group:default/orchid-developers'];
const INFO = 'apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata:\n  name: app\n  annotations:\n    everesto.live/image: ghcr.io/everesto-inc/app\nspec:\n  system: orchid\n';
const KUST = (tag: string) => `apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nimages:\n  - name: ghcr.io/everesto-inc/app\n    newTag: ${tag}\n`;
const runs = { workflow_runs: [
  { name: 'CI', event: 'push', head_sha: 'aaaaaaa111', created_at: 't1', display_title: 'one', html_url: 'u1' },
  { name: 'CI', event: 'pull_request', head_sha: 'bbbbbbb222' },
  { name: 'Docs', event: 'push', head_sha: 'ccccccc333' },
  { name: 'CI', event: 'push', head_sha: 'ddddddd444', created_at: 't2', display_title: 'two', html_url: 'u2' },
] };

/** gh stub: path → answer ({ ok, status, json }); unknown paths = 404 */
const ghAnswers = (table: Record<string, { status?: number; json?: unknown }>) => m(actions.gh).mockImplementation(async (_t: string, method: string, path: string) => {
  const hit = table[`${method} ${path}`] ?? Object.entries(table).find(([k]) => `${method} ${path}`.startsWith(k))?.[1];
  const status = hit ? hit.status ?? 200 : 404;
  return { ok: status < 300, status, json: hit?.json };
});
const files = (table: Record<string, string | undefined>) => m(manage.readFile).mockImplementation(async (_t: string, repo: string, path: string) => table[`${repo}/${path}`]);
const input = (over: Record<string, unknown> = {}) => ({ secrets: [{ name: 'DB', value: 'v' }, { name: 'KEY' }], config: [{ name: 'MODE', value: 'x' }], port: 8080, memoryMi: 192, replicas: 1, publicUrl: true, ...over }) as any;

beforeEach(() => {
  jest.clearAllMocks();
  m(manage.appInfo).mockResolvedValue({ info: INFO, project: 'orchid' });
  m(tenants.nsKeyFree).mockResolvedValue(true);
  m(inf.infisicalSetup).mockResolvedValue({ project: 'orchid-app-gitops', projectSlug: 's', url: 'https://inf.test', projectUrl: 'https://inf.test/p' });
  m(k8s.argoApp).mockResolvedValue({ exists: true });
  ghAnswers({ 'GET /repos/Everesto-Inc/app/actions/runs': { json: runs }, 'GET /repos/Everesto-Inc/app-gitops': { status: 404 }, 'POST /orgs/Everesto-Inc/repos': {}, 'PUT ': {}, 'PATCH ': {} });
});

describe('builds', () => {
  it('last successful CI builds on main = the images that exist', async () => {
    expect(await builds(config, 'app')).toEqual([{ tag: 'sha-aaaaaaa', at: 't1', title: 'one', url: 'u1' }, { tag: 'sha-ddddddd', at: 't2', title: 'two', url: 'u2' }]);
  });
});

describe('createDeployment', () => {
  it('maintainers+: Infisical first, then the gitops repo, the catalog entry and the tenant file', async () => {
    m(k8s.argoApp).mockResolvedValue(undefined); // no root app yet → bootstrap command
    const out = await createDeployment(config, 'app', input({ nsKey: 'Web' }), MAINT, 'jacer7');
    expect(m(inf.infisicalSetup).mock.invocationCallOrder[0]).toBeLessThan(m(manage.commit).mock.invocationCallOrder[0]);
    expect(out.tag).toBe('sha-aaaaaaa');
    expect(out.done[0]).toBe('Infisical project orchid-app-gitops / dev: 2 secret(s) (empty ones = CHANGE_ME, set them in Infisical)');
    expect(out.commands[0].title).toMatch(/ONE-TIME platform bootstrap/);
    const repoFiles = m(manage.commit).mock.calls[0][3].map((f: any) => f.path);
    expect(repoFiles).toEqual(expect.arrayContaining(['apps/dev/kustomization.yaml', 'apps/dev/ingress.yaml', 'deployment.json', 'grafana/dashboard.json', 'docs/index.md']));
    expect(JSON.parse(m(manage.commit).mock.calls[0][3].find((f: any) => f.path === 'deployment.json').content)).toMatchObject({ nsKey: 'web', secrets: ['DB', 'KEY'] });
    expect(m(manage.commit).mock.calls[1][3][0].content).toContain('name: app-gitops');
    expect(m(tenants.writeTenant)).toHaveBeenCalledWith('tok', 'orchid', 'app', expect.stringContaining('dev-web'), expect.any(String), 'https://inf.test', 'platform-eso');
  });
  it('no public URL, no dashboard, with Redis', async () => {
    m(redis.redisProvision).mockResolvedValue({ user: 'orchid-app', prefix: 'orchid:app:', secrets: [{ name: 'REDIS_URL', value: 'r' }] });
    const out = await createDeployment(config, 'app', input({ publicUrl: false, grafana: false, redis: true }), MAINT, 'jacer7');
    const repoFiles = m(manage.commit).mock.calls[0][3].map((f: any) => f.path);
    expect(repoFiles).not.toContain('apps/dev/ingress.yaml');
    expect(repoFiles).not.toContain('grafana/dashboard.json');
    expect(out.done).toContain('Redis: user orchid-app, keys orchid:app:* only → REDIS_URL + REDIS_KEY_PREFIX in Infisical / dev');
    expect(m(inf.infisicalSetup).mock.calls[0][4]).toContainEqual({ name: 'REDIS_URL', value: 'r' });
  });
  it('Infisical failing undoes the Redis user and creates nothing else', async () => {
    m(redis.redisProvision).mockResolvedValue({ user: 'u', prefix: 'p', secrets: [] });
    m(inf.infisicalSetup).mockRejectedValue(new Error('infisical down'));
    await expect(createDeployment(config, 'app', input({ redis: true }), MAINT, 'jacer7')).rejects.toThrow('infisical down');
    expect(m(redis.redisRemove)).toHaveBeenCalledWith(config, 'orchid', 'app');
    expect(m(manage.commit)).not.toHaveBeenCalled();
  });
  it.each([
    ['developer', { refs: DEV }, 403, /only maintainers/],
    ['no image', { info: INFO.replace(/ {4}everesto.live\/image.*\n/, '') }, 409, /builds no image/],
    ['bad name', { d: input({ secrets: [{ name: 'bad-name' }] }) }, 400, /invalid variable name/],
    ['too big', { d: input({ memoryMi: 4096 }) }, 400, /memory 64-1024/],
    ['health path', { d: input({ healthPath: 'health' }) }, 400, /health path/],
    ['redis clash', { d: input({ redis: true, config: [{ name: 'REDIS_URL', value: 'x' }] }) }, 400, /set by the Redis switch/],
    ['redis off', { d: input({ redis: true }), redisOff: true }, 409, /Redis is not connected/],
    ['bad ns', { d: input({ nsKey: 'bad_ns!' }) }, 400, /namespace name/],
    ['ns taken', { nsTaken: true }, 409, /already used or reserved/],
    ['repo exists', { exists: true }, 409, /already exists/],
    ['no build', { noBuild: true }, 409, /no successful build/],
    ['env template', { required: true }, 400, /requires a value for: SECRET_X/],
  ])('refuses: %s', async (_n, c: any, status, msg) => {
    if (c.info) m(manage.appInfo).mockResolvedValue({ info: c.info, project: 'orchid' });
    if (c.redisOff) m(redis.redisConfigured).mockReturnValueOnce(false);
    if (c.nsTaken) m(tenants.nsKeyFree).mockResolvedValue(false);
    if (c.required) m(envT.readEnvTemplate).mockResolvedValueOnce({ vars: [{ name: 'SECRET_X', kind: 'secret', required: true }] });
    ghAnswers({
      'GET /repos/Everesto-Inc/app/actions/runs': { json: c.noBuild ? { workflow_runs: [] } : runs },
      'GET /repos/Everesto-Inc/app-gitops': { status: c.exists ? 200 : 404 },
    });
    await expect(createDeployment(config, 'app', c.d ?? input(), c.refs ?? MAINT, 'x')).rejects.toMatchObject({ status, message: expect.stringMatching(msg) });
  });
  it('GitHub refusing the new repo is an error', async () => {
    ghAnswers({ 'GET /repos/Everesto-Inc/app/actions/runs': { json: runs }, 'GET /repos/Everesto-Inc/app-gitops': { status: 404 }, 'POST /orgs/Everesto-Inc/repos': { status: 422 } });
    await expect(createDeployment(config, 'app', input(), MAINT, 'x')).rejects.toThrow('cannot create app-gitops (422)');
  });
});

describe('deploy to dev', () => {
  it('sets the image tag in apps/dev (one of the last builds only)', async () => {
    files({ 'app-gitops/apps/dev/kustomization.yaml': KUST('sha-ddddddd') });
    const out = await deploy(config, 'app', 'sha-aaaaaaa', MAINT, 'jacer7');
    expect(out).toMatchObject({ from: 'sha-ddddddd', to: 'sha-aaaaaaa', commit: 'c123456', argocdApp: 'dev-app' });
    expect(m(manage.commit).mock.calls[0][3][0].content).toContain('newTag: sha-aaaaaaa');
    await expect(deploy(config, 'app', 'sha-ddddddd', MAINT, 'x')).rejects.toMatchObject({ status: 409 });
    await expect(deploy(config, 'app', 'sha-1234567', MAINT, 'x')).rejects.toMatchObject({ status: 400 });
    await expect(deploy(config, 'app', 'sha-aaaaaaa', DEV, 'x')).rejects.toMatchObject({ status: 403 });
    files({});
    await expect(deploy(config, 'app', 'sha-aaaaaaa', MAINT, 'x')).rejects.toMatchObject({ status: 404 });
  });
});

describe('promote to prod', () => {
  const stores = 'apiVersion: external-secrets.io/v1\nkind: ClusterSecretStore\nmetadata:\n  name: infisical-app-dev\nspec:\n  provider:\n    infisical:\n      hostAPI: https://inf.test\n      secretsScope:\n        projectSlug: s\n';
  beforeEach(() => ghAnswers({ 'GET /repos/Everesto-Inc/app-gitops/git/ref/heads/main': { json: { object: { sha: 'h' } } }, 'POST ': { json: { html_url: 'https://github.com/pr/7' } }, 'PATCH ': {} }));
  it('first promote: creates apps/prod + prod secrets + prod in the tenant file, opens a PR (managers only)', async () => {
    files({
      'app-gitops/apps/dev/kustomization.yaml': KUST('sha-aaaaaaa'), 'app-gitops/deployment.json': '{"redis":true,"secrets":["DB"]}',
      'app-gitops/apps/dev/deployment.yaml': 'kind: Deployment\n', 'app-gitops/apps/dev/service.yaml': 'kind: Service\n', 'app-gitops/argocd/secret-stores.yaml': stores,
    });
    m(redis.redisProvision).mockResolvedValue({ secrets: [{ name: 'REDIS_URL', value: 'r' }] });
    const out = await promote(config, 'app', MANAGER, 'jacer7');
    expect(out).toMatchObject({ url: 'https://github.com/pr/7', to: 'sha-aaaaaaa' });
    expect(m(inf.infisicalSetup)).toHaveBeenCalledWith(config, 'orchid', 'app', 'prod', [{ name: 'DB' }, { name: 'REDIS_URL', value: 'r' }]);
    expect(m(tenants.writeTenant)).toHaveBeenCalledWith('tok', 'orchid', 'app', expect.stringContaining('prod-app'), expect.any(String), 'https://inf.test');
    expect(m(manage.commit).mock.calls[0][4]).toBe('promote-sha-aaaaaaa');
    await expect(promote(config, 'app', MAINT, 'x')).rejects.toMatchObject({ status: 403 });
  });
  it('later promotes only change the prod tag; same tag or no dev tag = nothing to do', async () => {
    files({ 'app-gitops/apps/dev/kustomization.yaml': KUST('sha-aaaaaaa'), 'app-gitops/apps/prod/kustomization.yaml': KUST('sha-ddddddd') });
    const out = await promote(config, 'app', MANAGER, 'jacer7');
    expect(out.from).toBe('sha-ddddddd');
    expect(m(manage.commit).mock.calls[0][3]).toEqual([{ path: 'apps/prod/kustomization.yaml', content: expect.stringContaining('newTag: sha-aaaaaaa') }]);
    files({ 'app-gitops/apps/dev/kustomization.yaml': KUST('sha-aaaaaaa'), 'app-gitops/apps/prod/kustomization.yaml': KUST('sha-aaaaaaa') });
    await expect(promote(config, 'app', MANAGER, 'x')).rejects.toMatchObject({ status: 409, message: 'prod already runs sha-aaaaaaa' });
    files({ 'app-gitops/apps/dev/kustomization.yaml': 'kind: Kustomization\n' });
    await expect(promote(config, 'app', MANAGER, 'x')).rejects.toMatchObject({ status: 409 });
  });
  it('first promote needs the secret stores; GitHub refusing the PR is an error', async () => {
    files({ 'app-gitops/apps/dev/kustomization.yaml': KUST('sha-aaaaaaa') });
    await expect(promote(config, 'app', MANAGER, 'x')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/secret-stores/) });
    files({ 'app-gitops/apps/dev/kustomization.yaml': KUST('sha-aaaaaaa'), 'app-gitops/apps/prod/kustomization.yaml': KUST('sha-ddddddd') });
    ghAnswers({ 'GET /repos/Everesto-Inc/app-gitops/git/ref/heads/main': { json: { object: { sha: 'h' } } }, 'POST ': { status: 500 }, 'PATCH ': {} });
    await expect(promote(config, 'app', MANAGER, 'x')).rejects.toThrow();
  });
});

describe('delete deployment', () => {
  const infoWithCd = `${INFO}---\napiVersion: backstage.io/v1alpha1\nkind: Resource\nmetadata:\n  name: app-gitops\nspec:\n  type: gitops\n`;
  it('removes repo, catalog entry, legacy CI stage, tenant file, Infisical, Redis — keeps the images', async () => {
    m(manage.appInfo).mockResolvedValue({ info: infoWithCd, project: 'orchid' });
    files({ 'app/.github/workflows/ci.yml': 'jobs:\n  ci:\n    steps:\n      - name: Deploy dev (ArgoCD)\n        run: x\n' });
    ghAnswers({ 'DELETE /repos/Everesto-Inc/app/actions/secrets/GITOPS_DEPLOY_KEY': {}, 'DELETE /repos/Everesto-Inc/app-gitops': {} });
    m(inf.infisicalDelete).mockResolvedValue({ done: ['Infisical project'], warn: ['w'] });
    const unregister = jest.fn(async () => undefined);
    const out = await deleteDeployment(config, 'app', MAINT, 'jacer7', unregister);
    expect(out.done).toEqual(['app: catalog-info.yaml + .github/workflows/ci.yml updated', 'secret GITOPS_DEPLOY_KEY', 'catalog entry', 'GitHub repo Everesto-Inc/app-gitops',
      'ArgoCD apps, secret stores and ESO login: removed from git — ArgoCD deletes them within ~3 min', 'Infisical project']);
    expect(out.warn).toEqual(['w', 'kept: the images in ghcr.io']);
    expect(m(manage.commit).mock.calls[0][3][0].content).not.toContain('app-gitops');
  });
  it('protected, wrong role, or GitHub refusing the delete', async () => {
    m(manage.appInfo).mockResolvedValue({ info: `${INFO}  annotations:\n    everesto.live/protected: "true"\n`, project: 'orchid' });
    await expect(deleteDeployment(config, 'app', MAINT, 'x', jest.fn())).rejects.toMatchObject({ status: 403 });
    m(manage.appInfo).mockResolvedValue({ info: INFO, project: 'orchid' });
    await expect(deleteDeployment(config, 'app', DEV, 'x', jest.fn())).rejects.toMatchObject({ status: 403 });
    files({});
    ghAnswers({ 'DELETE /repos/Everesto-Inc/app-gitops': { status: 500 } });
    await expect(deleteDeployment(config, 'app', MAINT, 'x', jest.fn(async () => undefined))).rejects.toThrow('cannot delete app-gitops (500)');
  });
});

describe('cluster login', () => {
  it('rotates the login and writes the platform store once', async () => {
    files({ 'app-gitops/apps/dev/kustomization.yaml': KUST('sha-a') });
    const out = await newEsoLogin(config, 'app', MAINT, 'jacer7');
    expect(out.identity).toBe('eso-app');
    expect(m(manage.commit)).toHaveBeenCalledWith('tok', 'Platform_Ops', expect.any(String), [expect.objectContaining({ path: 'platform/tenants/_platform/store-platform-eso.yaml' })]);
    await expect(newEsoLogin(config, 'app', DEV, 'x')).rejects.toMatchObject({ status: 403 });
  });
});

describe('secrets (names only, values write-only)', () => {
  const api = jest.fn();
  beforeEach(() => {
    m(inf.infisical).mockResolvedValue({ api });
    m(inf.findInfisicalProject).mockResolvedValue({ id: 'w1', name: 'orchid-app-gitops' });
    m(meta.deployMeta).mockImplementation(async (_t: string, repo: string, p: string) => meta.parseDeployMeta(repo, p, '{"nsKey":"app"}'));
    api.mockImplementation(async (method: string) => (method === 'GET'
      ? { ok: true, json: { secrets: [{ secretKey: 'B', updatedAt: 't', secretValue: 'x' }, { secretKey: 'A', createdAt: 't0', secretValue: 'CHANGE_ME' }] } }
      : { ok: true, json: {} }));
  });
  it('lists names sorted, never values; who may edit depends on the env', async () => {
    const dev = await secretsList(config, 'app', 'dev', DEV);
    expect(dev.secrets).toEqual([{ name: 'A', updatedAt: 't0', placeholder: true }, { name: 'B', updatedAt: 't', placeholder: false }]);
    expect(dev).toMatchObject({ canEdit: true, externalSecret: 'app', applyCmd: expect.stringContaining('-n dev-app annotate externalsecret app') });
    expect((await secretsList(config, 'app', 'prod', DEV)).canEdit).toBe(false);
    await expect(secretsList(config, 'app', 'dev', ['group:default/lotus-developers'])).rejects.toMatchObject({ status: 403 });
    expect(await secretPlaceholders(config, 'app', 'dev')).toBe(1);
  });
  it('set (PATCH, else POST for a new one) and delete — by role', async () => {
    api.mockImplementation(async (method: string) => ({ ok: method !== 'PATCH', json: {} }));
    expect(await secretSet(config, 'app', 'dev', 'NEW', 'v', DEV)).toMatchObject({ saved: 'NEW' });
    expect(api.mock.calls.map(c => c[0])).toEqual(['PATCH', 'POST']);
    await expect(secretSet(config, 'app', 'prod', 'NEW', 'v', DEV)).rejects.toMatchObject({ status: 403 });
    await expect(secretSet(config, 'app', 'dev', 'bad name', 'v', DEV)).rejects.toMatchObject({ status: 400 });
    await expect(secretSet(config, 'app', 'dev', 'A', '', DEV)).rejects.toMatchObject({ status: 400 });
    expect(await secretDelete(config, 'app', 'dev', 'A', DEV)).toMatchObject({ deleted: 'A' });
    await expect(secretDelete(config, 'app', 'dev', 'bad name', DEV)).rejects.toMatchObject({ status: 400 });
    api.mockResolvedValue({ ok: false, status: 500 });
    await expect(secretSet(config, 'app', 'dev', 'A', 'v', DEV)).rejects.toMatchObject({ status: 502 });
    await expect(secretDelete(config, 'app', 'dev', 'A', DEV)).rejects.toMatchObject({ status: 502 });
    await expect(secretsList(config, 'app', 'dev', DEV)).rejects.toMatchObject({ status: 502 });
    await expect(secretPlaceholders(config, 'app', 'dev')).rejects.toMatchObject({ status: 502 });
  });
  it('a platform deployment (Backstage itself): its own Infisical project, prod only, read-only', async () => {
    const platform = '{"nsKey":"backstage","platform":{"envs":["prod"],"infisicalProject":"backstage","externalSecret":"backstage-secrets","deployment":"backstage"}}';
    m(meta.deployMeta).mockImplementation(async (_t: string, repo: string, p: string) => meta.parseDeployMeta(repo, p, platform));
    m(inf.findInfisicalProjectNamed).mockResolvedValue({ id: 'wb', name: 'backstage' });
    const prod = await secretsList(config, 'app', 'prod', MANAGER);
    expect(prod).toMatchObject({ canEdit: false, envs: ['prod'], applyCmd: expect.stringContaining('externalsecret backstage-secrets') });
    expect(prod.applyCmd).toContain('rollout restart deployment backstage');
    expect(await secretsList(config, 'app', 'dev', MANAGER)).toMatchObject({ env: 'dev', secrets: [], canEdit: false });
    await expect(secretSet(config, 'app', 'prod', 'A', 'v', MANAGER)).rejects.toMatchObject({ status: 409 });
    await expect(secretDelete(config, 'app', 'prod', 'A', MANAGER)).rejects.toMatchObject({ status: 409 });
    m(inf.findInfisicalProjectNamed).mockResolvedValue(undefined);
    await expect(secretsList(config, 'app', 'prod', MANAGER)).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/Infisical project backstage not found/) });
  });
});
