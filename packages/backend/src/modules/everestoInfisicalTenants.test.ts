import { ConfigReader } from '@backstage/config';
import { fakeNet, ghCommitRoutes, ghFile } from './everestoFakeNet.test';
import { findInfisicalProjectNamed, infisical, infisicalDelete, infisicalSetup } from './everestoInfisical';
import { ensurePlatformEso, nsKeyFree, nsKeyOf, removeTenant, rotateEsoLogin, sizeOf, tenantYaml, writeTenant } from './everestoTenants';

const I = 'https://infisical.test';
const config = new ConfigReader({ infisical: { url: I, clientId: 'id', clientSecret: 'sec', organizationId: 'org1//' } });
const login = { method: 'POST', url: '/api/v1/auth/universal-auth/login', body: { accessToken: 'at' } };
const GH = 'https://api.github.com/repos/Everesto-Inc';

describe('Infisical client', () => {
  it('refuses without configuration, fails clearly when the login fails, trims the org id', async () => {
    await expect(infisical(new ConfigReader({}))).rejects.toMatchObject({ status: 409 });
    fakeNet([{ method: 'POST', url: '/auth/universal-auth/login', body: {} }]);
    await expect(infisical(config)).rejects.toMatchObject({ status: 502 });
    const net = fakeNet([login, { url: '/api/x', body: 'plain text' }]);
    const c = await infisical(config);
    expect(c.orgId).toBe('org1');
    expect((await c.api('GET', '/api/x')).json).toBe('plain text');
    expect(net.calls[1].url).toBe(`${I}/api/x`);
    expect(await findInfisicalProjectNamed(c.api, 'backstage')).toBeUndefined();
  });
  it('setup: creates project, secrets (CHANGE_ME when empty) and the eso-<app> identity with a login', async () => {
    const net = fakeNet([login,
      { method: 'GET', url: '/api/v1/workspace', body: { workspaces: [] } },
      { method: 'POST', url: '/api/v2/workspace', body: { project: { id: 'w1', name: 'orchid-app-gitops', slug: 'orchid-app-gitops-x' } } },
      { method: 'POST', url: /secrets\/raw\/EXISTS/, status: 400, body: { message: 'Secret already exists' } },
      { method: 'POST', url: '/api/v3/secrets/raw/', body: {} },
      { method: 'GET', url: 'identity-memberships', body: { identityMemberships: [] } },
      { method: 'POST', url: '/api/v1/identities', body: { identity: { id: 'i1' } } },
      { method: 'POST', url: '/client-secrets', body: { clientSecret: 'cs' } },
      { method: 'POST', url: '/universal-auth/identities/i1', body: { identityUniversalAuth: { clientId: 'cid' } } },
      { method: 'POST', url: '/identity-memberships/i1', body: {} },
    ]);
    const r = await infisicalSetup(config, 'orchid', 'app', 'dev', [{ name: 'DB', value: 'v' }, { name: 'EMPTY' }, { name: 'EXISTS' }]);
    expect(r).toEqual({ url: I, projectSlug: 'orchid-app-gitops-x', projectUrl: `${I}/project/w1/secrets/overview`, identity: 'eso-app', project: 'orchid-app-gitops', clientId: 'cid', clientSecret: 'cs' });
    expect(net.sent('POST', '/secrets/raw/EMPTY')[0].body.secretValue).toBe('CHANGE_ME');
  });
  it('setup: reuses an existing project + identity; reports Infisical failures', async () => {
    fakeNet([login, { method: 'GET', url: '/api/v1/workspace', body: { workspaces: [{ id: 'w1', name: 'app-gitops', slug: 's' }] } },
      { method: 'GET', url: 'identity-memberships', body: { identityMemberships: [{ identity: { name: 'eso-app', id: 'i1' } }] } }]);
    expect(await infisicalSetup(config, 'orchid', 'app', 'dev', [])).toMatchObject({ project: 'app-gitops', projectSlug: 's' });
    fakeNet([login, { method: 'GET', url: '/api/v1/workspace', body: { workspaces: [] } }, { method: 'POST', url: '/api/v2/workspace', status: 403 }]);
    await expect(infisicalSetup(config, 'orchid', 'app', 'dev', [])).rejects.toThrow('cannot create project orchid-app-gitops (403)');
    fakeNet([login, { method: 'GET', url: '/api/v1/workspace', body: { workspaces: [{ id: 'w1', name: 'orchid-app-gitops' }] } }, { method: 'POST', url: '/secrets/raw/', status: 500 }]);
    await expect(infisicalSetup(config, 'orchid', 'app', 'dev', [{ name: 'A', value: 'b' }])).rejects.toThrow('cannot create secret A');
    fakeNet([login, { method: 'GET', url: '/api/v1/workspace', body: { workspaces: [{ id: 'w1', name: 'orchid-app-gitops' }] } }, { method: 'GET', url: 'identity-memberships', body: {} }, { method: 'POST', url: '/api/v1/identities', status: 500 }]);
    await expect(infisicalSetup(config, 'orchid', 'app', 'dev', [])).rejects.toThrow('cannot create identity eso-app');
    fakeNet([login, { method: 'GET', url: '/api/v1/workspace', body: { workspaces: [{ id: 'w1', name: 'orchid-app-gitops' }] } }, { method: 'GET', url: 'identity-memberships', body: {} },
      { method: 'POST', url: '/api/v1/identities', body: { identity: { id: 'i1' } } }, { method: 'POST', url: '/client-secrets', status: 500 }, { method: 'POST', url: 'i1', body: {} }]);
    await expect(infisicalSetup(config, 'orchid', 'app', 'dev', [])).rejects.toThrow('identity eso-app setup failed');
  });
  it('delete: project + identity, warnings instead of errors', async () => {
    expect((await infisicalDelete(new ConfigReader({}), 'orchid', 'app')).warn[0]).toMatch(/Infisical not reachable/);
    fakeNet([login, { method: 'GET', url: '/api/v1/workspace', body: { workspaces: [{ id: 'w1', name: 'orchid-app-gitops' }] } },
      { method: 'GET', url: 'identity-memberships', body: { identityMemberships: [{ identity: { name: 'eso-app', id: 'i1' } }] } }, { method: 'DELETE', url: I, body: {} }]);
    expect(await infisicalDelete(config, 'orchid', 'app')).toEqual({ done: ['Infisical project orchid-app-gitops (all its secrets)', 'Infisical identity eso-app'], warn: [] });
    fakeNet([login, { method: 'GET', url: '/api/v1/workspace', body: { workspaces: [{ id: 'w1', name: 'orchid-app-gitops' }] } },
      { method: 'GET', url: 'identity-memberships', body: { identityMemberships: [{ identity: { name: 'eso-app', id: 'i1' } }] } }, { method: 'DELETE', url: I, status: 403 }]);
    expect((await infisicalDelete(config, 'orchid', 'app')).warn).toEqual(['could not delete Infisical project orchid-app-gitops (403)', 'could not delete identity eso-app (403)']);
  });
});

describe('platform-eso + per-app cluster login', () => {
  const eso = [login,
    { method: 'GET', url: '/api/v1/workspace', body: { workspaces: [] } },
    { method: 'POST', url: '/api/v2/workspace', body: { workspace: { id: 'pw', slug: 'platform-eso' } } },
    { method: 'GET', url: 'identity-memberships', body: { identityMemberships: [{ identity: { name: 'k8s-eso', id: 'k1' } }, { identity: { name: 'eso-app', id: 'i1' } }] } },
    { method: 'GET', url: '/universal-auth/identities/i1', body: { identityUniversalAuth: { clientId: 'cid' } } },
    { method: 'POST', url: '/client-secrets', body: { clientSecret: 'cs' } },
    { method: 'PATCH', url: /secrets\/raw\/APP_CLIENT_ID/, status: 404 },
    { method: '*', url: I, body: {} }];
  it('creates platform-eso once, lets the cluster read it, rotates an app login into it', async () => {
    const net = fakeNet(eso);
    expect(await ensurePlatformEso(config)).toMatchObject({ wsId: 'pw', slug: 'platform-eso' });
    expect(net.sent('POST', '/identity-memberships/k1')).toHaveLength(1);
    expect(await rotateEsoLogin(config, 'app', 'jacer7')).toBe('platform-eso');
    expect(net.sent('POST', '/secrets/raw/APP_CLIENT_ID')[0].body).toMatchObject({ secretValue: 'cid', workspaceId: 'pw' }); // PATCH 404 → POST
    expect(net.sent('PATCH', '/secrets/raw/APP_CLIENT_SECRET')[0].body.secretValue).toBe('cs');
  });
  it('explains what is missing', async () => {
    fakeNet([login, { method: 'GET', url: '/api/v1/workspace', body: {} }, { method: 'POST', url: '/api/v2/workspace', status: 500 }]);
    await expect(ensurePlatformEso(config)).rejects.toThrow('cannot create project platform-eso');
    fakeNet([login, { method: 'GET', url: '/api/v1/workspace', body: { workspaces: [{ name: 'platform-eso', id: 'pw' }] } }, { method: 'GET', url: 'identity-memberships', body: {} }]);
    await expect(rotateEsoLogin(config, 'app', 'x')).rejects.toMatchObject({ status: 404 });
    fakeNet([...eso.slice(0, 4), { method: 'GET', url: '/universal-auth/identities/i1', status: 500 }, { method: '*', url: I, body: {} }]);
    await expect(rotateEsoLogin(config, 'app', 'x')).rejects.toThrow('cannot create a login for eso-app');
    fakeNet([...eso.slice(0, 6), { method: 'PATCH', url: '/secrets/raw/', status: 500 }, { method: 'POST', url: '/secrets/raw/', status: 500 }, { method: '*', url: I, body: {} }]);
    await expect(rotateEsoLogin(config, 'app', 'x')).rejects.toThrow('cannot store the login of eso-app');
  });
});

describe('tenant files in Platform_Ops', () => {
  const other = 'apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: dev-other\nspec:\n  destination:\n    namespace: dev-other\n';
  const tree = { url: `${GH}/Platform_Ops/git/trees/main?recursive=1`, body: { tree: [
    { path: 'platform/tenants/orchid/app.yaml' }, { path: 'platform/tenants/orchid/other.yaml' }, { path: 'platform/tenants/orchid/appproject.yaml' },
    { path: 'platform/tenants/lotus/x.yaml' }, { path: 'platform/tenants/_platform/store-platform-eso.yaml' }] } };
  it('writes the tenant file + regenerates the space project from all its tenant files (+ the platform store once)', async () => {
    const net = fakeNet([tree, { url: `${GH}/Platform_Ops/contents/platform/tenants/orchid/other.yaml`, body: ghFile(other) }, ...ghCommitRoutes('Platform_Ops')]);
    const content = tenantYaml('app', 'orchid', ['dev'], 'slug', I, 'app', { memoryMi: 256, replicas: 1 });
    await writeTenant('tok', 'orchid', 'app', content, 'msg', I, 'platform-eso');
    const files = net.sent('POST', 'git/trees')[0].body.tree.map((f: any) => f.path);
    expect(files).toEqual(['platform/tenants/orchid/app.yaml', 'platform/tenants/orchid/appproject.yaml', 'platform/tenants/_platform/store-platform-eso.yaml']);
    const project = net.sent('POST', 'git/trees')[0].body.tree[1].content;
    expect(project).toContain('namespace: dev-app');
    expect(project).toContain('namespace: dev-other');
  });
  it('removing writes one delete; a race is retried once', async () => {
    const net = fakeNet([...ghCommitRoutes('Platform_Ops')]);
    net.on({ method: 'PATCH', url: 'git/refs/heads/', status: 422, once: true });
    await removeTenant('tok', 'orchid', 'app', 'jacer7');
    expect(net.sent('POST', 'git/trees')).toHaveLength(2);
    expect(net.sent('POST', 'git/trees')[1].body.tree).toEqual([{ path: 'platform/tenants/orchid/app.yaml', mode: '100644', type: 'blob', sha: null }]);
  });
  it('size + namespace key from deployment.json, with safe fallbacks', async () => {
    fakeNet([{ url: `${GH}/a-gitops/contents/deployment.json`, body: ghFile('{"memoryMi":512,"replicas":2,"nsKey":"web"}') }, { url: `${GH}/b-gitops/contents/deployment.json`, body: ghFile('{bad') }]);
    expect(await sizeOf('tok', 'a')).toEqual({ memoryMi: 512, replicas: 2 });
    expect(await sizeOf('tok', 'b')).toEqual({ memoryMi: 256, replicas: 1 });
    expect(await sizeOf('tok', 'c')).toEqual({ memoryMi: 256, replicas: 1 });
    expect(await nsKeyOf('tok', 'a', 'orchid')).toBe('web');
    expect(await nsKeyOf('tok', 'b', 'orchid')).toBe('orchid');
    expect(await nsKeyOf('tok', 'c', 'orchid')).toBe('orchid');
  });
  it('a namespace key is free unless reserved or used by another app', async () => {
    fakeNet([tree, { url: `${GH}/Platform_Ops/contents/platform/tenants/orchid/other.yaml`, body: ghFile(other) }, { url: `${GH}/Platform_Ops/contents/platform/tenants/lotus/x.yaml`, status: 404 }]);
    expect(await nsKeyFree('tok', 'backstage', 'app')).toBe(false);
    expect(await nsKeyFree('tok', 'other', 'app')).toBe(false);
    expect(await nsKeyFree('tok', 'fresh', 'app')).toBe(true);
  });
});
