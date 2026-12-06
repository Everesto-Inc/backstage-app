/** Application tools (Edit pipeline) + delete application, and the Redis client (against a tiny local RESP server). */
import { createServer, Server } from 'node:net';
import { ConfigReader } from '@backstage/config';
import { fakeNet, ghCommitRoutes, ghFile } from './everestoFakeNet.test';
import { appInfo, deleteApp, setTools } from './everestoManage';
import { ciYml } from './everestoLoop';
import { redisProvision, redisRemove, redisRun } from './everestoRedis';
import * as actions from './everestoActions';
import * as registry from './everestoRegistry';
import * as tenants from './everestoTenants';
import * as inf from './everestoInfisical';

function mockLazy(path: string, overrides: Record<string, unknown>) {
  return new Proxy({}, { get: (_t, k: string) => (k in overrides ? overrides[k] : jest.requireActual(path)[k]) });
}
jest.mock('./everestoActions', () => mockLazy('./everestoActions', { githubToken: jest.fn(async () => 'tok'), sonarProvision: jest.fn(async () => undefined), sonarRemove: jest.fn(async () => undefined) }));
jest.mock('./everestoRegistry', () => mockLazy('./everestoRegistry', { spaceOf: jest.fn(async () => 'orchid'), unregisterApp: jest.fn(async () => undefined) }));
jest.mock('./everestoTenants', () => mockLazy('./everestoTenants', { removeTenant: jest.fn(async () => undefined) }));
jest.mock('./everestoInfisical', () => mockLazy('./everestoInfisical', { infisicalDelete: jest.fn(async () => ({ done: ['Infisical project'], warn: [] })) }));

const m = (f: unknown) => f as jest.Mock;
const config = new ConfigReader({});
const GH = 'https://api.github.com/repos/Everesto-Inc';
const MAINT = ['group:default/orchid-maintainers'];
const MANAGER = ['group:default/orchid-managers'];
const CATALOG = 'apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata:\n  name: app\n  annotations:\n    sonarqube.org/project-key: app\nspec:\n  system: orchid\n';
const S10 = 'd288ef304e4f10102727004981f3855ba9fcccf1';
const V10 = `jobs:\n  ci:\n    steps:\n      - name: Tests + coverage\n        uses: Everesto-Inc/loop/stages/install@${S10} # v1.0.0\n        with: { stack: python }\n\n      - name: Quality gate (SonarQube)\n        uses: Everesto-Inc/loop/stages/sonarqube@${S10} # v1.0.0\n\n      - name: Build + scan image (Trivy)\n        id: image\n        uses: Everesto-Inc/loop/stages/build-image@${S10} # v1.0.0\n`;
const repo = (ci: string | undefined, extra: any[] = []) => fakeNet([
  ...extra,
  { url: `${GH}/app/contents/catalog-info.yaml`, body: ghFile(CATALOG) },
  ...(ci ? [{ url: `${GH}/app/contents/.github/workflows/ci.yml`, body: ghFile(ci) }] : []),
  ...ghCommitRoutes('app'),
]);

beforeEach(() => jest.clearAllMocks());

describe('appInfo', () => {
  it('needs catalog-info.yaml and a registered space', async () => {
    fakeNet();
    await expect(appInfo('tok', 'app')).rejects.toMatchObject({ status: 404 });
    repo(undefined);
    m(registry.spaceOf).mockResolvedValueOnce(undefined);
    await expect(appInfo('tok', 'app')).rejects.toMatchObject({ status: 409 });
    expect(await appInfo('tok', 'app')).toMatchObject({ project: 'orchid', sonarKey: 'app', app: 'app' });
  });
});

describe('setTools (Edit pipeline)', () => {
  it('Loop pipeline: switches + Dependabot on, SonarQube on (project first), one commit', async () => {
    const net = repo(ciYml('app', 'python', { tests: true, semgrep: false, sonarqube: false, trivy: 'enforce' }, 'ubuntu-24.04-arm'),
      [{ url: `${GH}/app/contents/sonar-project.properties`, body: ghFile('sonar.projectKey=old\nsonar.sources=.\n') }]);
    const out = await setTools(config, 'app', { lint: true, sonarqube: true, dependabot: true }, MAINT, 'jacer7');
    expect(out.changed).toBe(true);
    expect(out.done).toEqual(expect.arrayContaining(['add lint', 'add dependabot']));
    expect(actions.sonarProvision).toHaveBeenCalledWith(config, 'Everesto-Inc', 'app', 'app', ['orchid']);
    const paths = net.sent('POST', 'git/trees')[0].body.tree.map((f: any) => f.path);
    expect(paths).toEqual(['.github/dependabot.yml', 'sonar-project.properties', '.github/workflows/ci.yml', 'catalog-info.yaml']);
    expect(net.sent('POST', 'git/trees')[0].body.tree[1].content).toBe('sonar.projectKey=app\nsonar.sources=.\n');
  });
  it('SonarQube off deletes the project after the commit; nothing changed = no commit', async () => {
    const ci = ciYml('app', 'python', { tests: true, semgrep: false, sonarqube: true, trivy: 'enforce' }, 'ubuntu-24.04-arm');
    repo(ci, [{ url: `${GH}/app/contents/.github/dependabot.yml`, body: ghFile('version: 2\n') }]);
    const off = await setTools(config, 'app', { sonarqube: false, dependabot: false }, MAINT, 'x');
    expect(off.done).toEqual(expect.arrayContaining(['remove sonarqube', 'remove dependabot', 'deleted SonarQube project app + secret SONAR_TOKEN']));
    expect(actions.sonarRemove).toHaveBeenCalledWith(config, 'Everesto-Inc', 'app', 'app');
    const net = repo(ci);
    expect(await setTools(config, 'app', { sonarqube: true }, MAINT, 'x')).toEqual({ changed: false, done: [] });
    expect(net.sent('POST', 'git/trees')).toHaveLength(0);
  });
  it('Loop v1.0 (stages): only SonarQube / Semgrep; newer switches need an upgrade', async () => {
    repo(V10);
    expect((await setTools(config, 'app', { semgrep: true }, MAINT, 'x')).done).toContain('add semgrep');
    repo(V10);
    await expect(setTools(config, 'app', { lint: true }, MAINT, 'x')).rejects.toMatchObject({ status: 409 });
    repo('jobs:\n  build:\n    runs-on: ubuntu-latest\n');
    await expect(setTools(config, 'app', { semgrep: true }, MAINT, 'x')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/not built on Loop/) });
    repo(undefined);
    await expect(setTools(config, 'app', { semgrep: true }, MAINT, 'x')).rejects.toMatchObject({ status: 409 });
    await expect(setTools(config, 'app', { semgrep: true }, ['group:default/orchid-developers'], 'x')).rejects.toMatchObject({ status: 403 });
  });
});

describe('deleteApp', () => {
  it('managers: Sonar project, gitops repo + tenant + Infisical, catalog, repo, registry', async () => {
    const net = repo(undefined, [{ method: 'GET', url: `${GH}/app-gitops`, body: {} }, { method: 'DELETE', url: `${GH}/app-gitops`, status: 500 }, { method: 'DELETE', url: `${GH}/app`, body: {} }]);
    m(tenants.removeTenant).mockRejectedValueOnce(new Error('race'));
    m(actions.sonarRemove).mockRejectedValueOnce(new Error('sonar down'));
    const out = await deleteApp(config, 'app', MANAGER, jest.fn(async () => undefined));
    expect(out.done).toEqual(['Infisical project', 'catalog entry', 'GitHub repo Everesto-Inc/app (with its Actions + secrets)', 'app registry entry']);
    expect(out.warn).toEqual(['Error: sonar down', 'could not delete app-gitops (500)', 'tenant file not removed: Error: race', expect.stringMatching(/container images/)]);
    expect(net.sent('DELETE', `${GH}/app`)).toHaveLength(2);
  });
  it('no deployment; GitHub refusing the repo delete stops with what was done', async () => {
    repo(undefined, [{ method: 'DELETE', url: `${GH}/app`, status: 403 }]);
    m(registry.unregisterApp).mockRejectedValueOnce(new Error('x'));
    await expect(deleteApp(config, 'app', MANAGER, jest.fn(async () => { throw new Error('catalog down'); }))).rejects.toThrow(/cannot delete repo app \(403\)/);
  });
  it('platform apps and non-managers are refused', async () => {
    fakeNet([{ url: `${GH}/app/contents/catalog-info.yaml`, body: ghFile(`${CATALOG.replace('spec:', 'spec:')}`.replace('  annotations:\n', '  annotations:\n    everesto.live/protected: "true"\n')) }]);
    await expect(deleteApp(config, 'app', MANAGER, jest.fn())).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/part of the platform/) });
    repo(undefined);
    await expect(deleteApp(config, 'app', MAINT, jest.fn())).rejects.toMatchObject({ status: 403 });
  });
});

describe('Redis', () => {
  // minimal RESP server: answers every command; ACL DELUSER → :2, a command named FAIL → error
  let server: Server;
  let port = 0;
  const seen: string[] = [];
  beforeAll(async () => {
    server = createServer(sock => {
      sock.on('error', () => undefined); // the client closes the socket when it is done
      let buf = '';
      sock.on('data', d => {
        buf += d.toString();
        const cmds = buf.split('*').filter(Boolean);
        buf = '';
        for (const c of cmds) {
          const parts = c.split('\r\n').filter((x, i) => i > 0 && !x.startsWith('$') && x !== '');
          seen.push(parts.join(' '));
          if (parts[0] === 'FAIL') sock.write('-ERR nope\r\n');
          else if (parts[1] === 'DELUSER') sock.write(':2\r\n');
          else if (parts[0] === 'BULK') sock.write('$5\r\nhello\r\n');
          else if (parts[0] === 'NIL') sock.write('$-1\r\n');
          else if (parts[0] === 'ARR') sock.write('*2\r\n+a\r\n:7\r\n');
          else sock.write('+OK\r\n');
        }
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as any).port;
  });
  afterAll(() => server.close());
  const url = () => `redis://backstage:pw@127.0.0.1:${port}`;

  it('runs commands after AUTH and parses every reply type', async () => {
    expect(await redisRun(url(), [['PING'], ['BULK'], ['NIL'], ['ARR']])).toEqual(['OK', 'hello', null, ['a', 7]]);
    expect(seen[0]).toBe('AUTH backstage pw');
  });
  it('a Redis error fails with the command name', async () => {
    await expect(redisRun(url(), [['FAIL', 'x']])).rejects.toThrow('Redis: FAIL x failed: ERR nope');
  });
  it('unreachable / slow Redis', async () => {
    await expect(redisRun('redis://u:p@127.0.0.1:1', [['PING']], 500)).rejects.toThrow(/Redis 127.0.0.1:1/);
    const silent = createServer(sock => sock.on('error', () => undefined));
    await new Promise<void>(r => silent.listen(0, '127.0.0.1', () => r()));
    await expect(redisRun(`redis://u:p@127.0.0.1:${(silent.address() as any).port}`, [['PING']], 100)).rejects.toThrow(/timeout/);
    silent.close();
  });
  it('provision: one ACL user per app + env with a random password; remove both users', async () => {
    const cfg = new ConfigReader({ redis: { adminUrl: url(), appHost: 'redis.internal:6379' } });
    const r = await redisProvision(cfg, 'orchid', 'app', 'prod');
    expect(r.user).toBe('orchid-app-prod');
    expect(r.secrets[0].value).toMatch(/^redis:\/\/orchid-app-prod:[0-9a-f]{48}@redis\.internal:6379/);
    expect(await redisRemove(cfg, 'orchid', 'app')).toEqual({ done: expect.arrayContaining([expect.stringMatching(/orchid-app/)]), warn: [] });
    await expect(redisProvision(config, 'orchid', 'app', 'dev')).rejects.toMatchObject({ status: 409 });
    expect(await redisRemove(config, 'orchid', 'app')).toEqual({ done: [], warn: [] });
    const down = new ConfigReader({ redis: { adminUrl: 'redis://u:p@127.0.0.1:1' } });
    expect((await redisRemove(down, 'orchid', 'app')).warn[0]).toMatch(/could not remove users orchid-app, orchid-app-prod/);
  });
});
