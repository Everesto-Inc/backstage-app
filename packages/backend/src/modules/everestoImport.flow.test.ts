/** Import repository: which repos are offered, the checks, the onboarding branch + PR, registry + catalog. */
import { ConfigReader } from '@backstage/config';
import { importProblem, importRepo, importableRepos, suggestName } from './everestoImport';
import * as actions from './everestoActions';
import * as manage from './everestoManage';
import * as registry from './everestoRegistry';

function mockLazy(path: string, overrides: Record<string, unknown>) {
  return new Proxy({}, { get: (_t, k: string) => (k in overrides ? overrides[k] : jest.requireActual(path)[k]) });
}
jest.mock('./everestoActions', () => mockLazy('./everestoActions', { githubToken: jest.fn(async () => 'tok'), gh: jest.fn(), sonarProvision: jest.fn(async () => undefined) }));
jest.mock('./everestoManage', () => mockLazy('./everestoManage', { commit: jest.fn(async () => 'c1'), readFile: jest.fn() }));
jest.mock('./everestoRegistry', () => mockLazy('./everestoRegistry', { readRegistry: jest.fn(), registerApp: jest.fn(async () => undefined) }));

const m = (f: unknown) => f as jest.Mock;
const config = new ConfigReader({});
const MAINT = ['group:default/orchid-maintainers'];
const b64 = (t: string) => Buffer.from(t).toString('base64');
const OLD_CI = 'jobs:\n  test:\n    steps:\n      - run: pytest -q\n';

type Answer = { status?: number; json?: unknown };
const ghAnswers = (table: Record<string, Answer>) => m(actions.gh).mockImplementation(async (_t: string, method: string, path: string) => {
  const key = `${method} ${path}`;
  const hit = table[key] ?? Object.entries(table).find(([k]) => key.startsWith(k))?.[1];
  const status = hit ? hit.status ?? 200 : 404;
  return { ok: status < 300, status, json: hit?.json };
});
const R = '/repos/Everesto-Inc/old-app';
const repoOk: Record<string, Answer> = {
  [`GET ${R}/git/ref/heads/main`]: { json: { object: { sha: 'h1' } } },
  [`POST ${R}/git/refs`]: { status: 422 },
  [`PATCH ${R}/git/refs/heads/backstage/onboard-loop`]: {},
  [`GET ${R}/contents/.github/workflows?ref=main`]: { json: [{ path: '.github/workflows/old.yml' }, { path: '.github/workflows/ci.yml' }, { path: '.github/workflows/notes.txt' }] },
  [`GET ${R}/contents/catalog-info.yaml`]: { json: {} },
  [`GET ${R}/contents/package.json`]: { json: {} },
  [`GET ${R}/contents/.github/workflows/ci.yml`]: { json: { content: b64(OLD_CI) } },
  [`GET ${R}/contents/sonar-project.properties`]: { json: { content: b64('sonar.projectKey=old\nsonar.sources=.\n') } },
  [`POST ${R}/pulls`]: { status: 422 },
  [`GET ${R}/pulls?state=open`]: { json: [{ html_url: 'https://github.com/pr/3' }] },
  [`PATCH ${R}`]: { status: 403 },
  [`GET ${R}`]: { json: { name: 'old-app', default_branch: 'main', private: false } },
};
const input = (over: Record<string, unknown> = {}) => ({ repo: 'old-app', stack: 'python', tests: true, lint: true, semgrep: false, sonarqube: true, dependabot: true, trivy: 'enforce', ...over }) as any;

beforeEach(() => {
  jest.clearAllMocks();
  m(registry.readRegistry).mockResolvedValue({ 'agency-backend': 'orchid' });
  m(manage.readFile).mockResolvedValue('targets:\n  - ./spaces/orchid.yaml\n');
});

describe('importableRepos', () => {
  it('lists every page; skips archived, forks, gitops, platform and registered repos', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ name: `app-${i}`, description: null, private: i % 2 === 0, pushed_at: 't' }));
    ghAnswers({
      'GET /orgs/Everesto-Inc/repos?per_page=100&page=1': { json: page1 },
      'GET /orgs/Everesto-Inc/repos?per_page=100&page=2': { json: [{ name: 'x-gitops' }, { name: 'loop' }, { name: 'agency-backend' }, { name: 'arch', archived: true }, { name: 'fk', fork: true }, { name: 'Bad Name' }, { name: 'keep' }] },
    });
    const list = await importableRepos(config);
    expect(list.map(r => r.name)).toEqual([...page1.map(r => r.name), 'Bad Name', 'keep']);
    expect(list.find(r => r.name === 'Bad Name')?.problem).toMatch(/rename it on GitHub.*"bad-name"/);
  });
});

describe('why a repo cannot be imported yet', () => {
  it('names Kubernetes can use; main as default branch', () => {
    expect(importProblem({ name: 'my_portfolio', default_branch: 'dev' })).toMatch(/"my-portfolio"/);
    expect(importProblem({ name: 'web', default_branch: 'dev' })).toMatch(/default branch is "dev"/);
    expect(importProblem({ name: 'web', default_branch: 'main' })).toBeUndefined();
    expect(suggestName('__My__Big_Portfolio!!')).toBe('my-big-portfolio');
  });
});

describe('importRepo', () => {
  it('onboards a repo: Sonar project, branch (reset when it exists), one commit, reused PR, registry, catalog', async () => {
    ghAnswers(repoOk);
    const out = await importRepo(config, 'orchid', input(), MAINT, 'jacer7');
    expect(out.prUrl).toBe('https://github.com/pr/3');
    expect(out.done).toEqual(expect.arrayContaining(['SonarQube project old-app + secret SONAR_TOKEN', 'pull request: https://github.com/pr/3', 'old-app registered in space orchid', 'catalog location added (the app appears in Backstage once the PR is merged)']));
    expect(out.warn).toEqual(['secret scanning not enabled (HTTP 403)']);
    const [, repo, , files, branch] = m(manage.commit).mock.calls[0];
    expect([repo, branch]).toEqual(['old-app', 'backstage/onboard-loop']);
    const byPath = Object.fromEntries(files.map((f: any) => [f.path, f.content]));
    expect(byPath['.github/workflows/old.yml']).toBeNull();
    expect(byPath['.github/workflows/ci.yml']).toContain('lint: true');
    expect(byPath['sonar-project.properties']).toBe('sonar.projectKey=old-app\nsonar.sources=.\n');
    expect(byPath['.github/dependabot.yml']).toContain('package-ecosystem: pip'); // python: pip (npm only for stack docker)
    expect(m(manage.commit).mock.calls[1][1]).toBe('everesto-catalog');
  });
  it('without Sonar / Dependabot, private repo, catalog not readable', async () => {
    ghAnswers({ ...repoOk, [`GET ${R}`]: { json: { name: 'old-app', default_branch: 'main', private: true } }, [`POST ${R}/git/refs`]: {}, [`POST ${R}/pulls`]: { json: { html_url: 'https://github.com/pr/4' } }, [`GET ${R}/contents/sonar-project.properties`]: { status: 404 } });
    m(manage.readFile).mockResolvedValue(undefined);
    const out = await importRepo(config, 'orchid', input({ sonarqube: false, dependabot: false }), MAINT, 'jacer7');
    expect(out.prUrl).toBe('https://github.com/pr/4');
    expect(actions.sonarProvision).not.toHaveBeenCalled();
    expect(out.warn).toEqual(['everesto-catalog/all.yaml not readable — the app appears after "Register existing component" by hand']);
  });
  it.each([
    ['bad names', { space: 'Bad!' }, 400],
    ['bad stack', { input: input({ stack: 'cobol' }) }, 400],
    ['developer', { refs: ['group:default/orchid-developers'] }, 403],
    ['missing repo', { gh: { [`GET ${R}`]: { status: 404 } } }, 404],
    ['already in a space', { gh: { [`GET ${R}`]: { json: { name: 'agency-backend', default_branch: 'main' } } }, input: input({ repo: 'agency-backend' }) }, 409],
    ['archived', { gh: { [`GET ${R}`]: { json: { name: 'old-app', archived: true, default_branch: 'main' } } } }, 409],
    ['branch master', { gh: { [`GET ${R}`]: { json: { name: 'old-app', default_branch: 'master' } } } }, 409],
    ['no head', { gh: { [`GET ${R}/git/ref/heads/main`]: {} } }, 502],
    ['branch not creatable', { gh: { [`PATCH ${R}/git/refs/heads/backstage/onboard-loop`]: { status: 500 } } }, 502],
    ['no PR at all', { gh: { [`GET ${R}/pulls?state=open`]: { json: [] } } }, 502],
  ])('refuses: %s', async (_n, c: any, status) => {
    const table = { ...repoOk, ...(c.gh ?? {}) };
    if (c.gh?.[`GET ${R}`]) table[`GET /repos/Everesto-Inc/${c.input?.repo ?? 'old-app'}`] = c.gh[`GET ${R}`];
    ghAnswers(table);
    await expect(importRepo(config, c.space ?? 'orchid', c.input ?? input(), c.refs ?? MAINT, 'x')).rejects.toMatchObject({ status });
  });
});
