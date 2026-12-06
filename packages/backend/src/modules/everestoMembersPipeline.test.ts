/** Members (catalog commit + GitHub teams / invitation) and the pipeline card data (GitHub, SonarQube, gitops). */
import { ConfigReader } from '@backstage/config';
import { fakeNet } from './everestoFakeNet.test';
import { addMember, removeMember } from './everestoMembers';
import { pipelineInsights } from './everestoPipeline';
import * as actions from './everestoActions';
import * as manage from './everestoManage';
import * as k8s from './everestoK8s';

function mockLazy(path: string, overrides: Record<string, unknown>) {
  return new Proxy({}, { get: (_t, k: string) => (k in overrides ? overrides[k] : jest.requireActual(path)[k]) });
}
jest.mock('./everestoActions', () => mockLazy('./everestoActions', { githubToken: jest.fn(async () => 'tok'), gh: jest.fn() }));
jest.mock('./everestoManage', () => mockLazy('./everestoManage', { commit: jest.fn(async () => 'c1'), readFile: jest.fn() }));
jest.mock('./everestoK8s', () => ({ argoApp: jest.fn(async () => ({ exists: true, sync: 'Synced' })) }));

const m = (f: unknown) => f as jest.Mock;
const config = new ConfigReader({ sonarqube: { baseUrl: 'https://sonar.test', apiKey: 'k' } });
type Answer = { status?: number; json?: unknown };
const ghAnswers = (table: Record<string, Answer>) => m(actions.gh).mockImplementation(async (_t: string, method: string, path: string) => {
  const key = `${method} ${path}`;
  // exact key, else the LONGEST matching prefix (…/app must not answer for …/app-gitops)
  const hit = table[key] ?? Object.entries(table).filter(([k]) => key.startsWith(k)).sort((a, b) => b[0].length - a[0].length)[0]?.[1];
  const status = hit ? hit.status ?? 200 : 404;
  return { ok: status < 300, status, json: hit?.json };
});
const files = (table: Record<string, string | undefined>) => m(manage.readFile).mockImplementation(async (_t: string, repo: string, path: string) => table[`${repo}/${path}`]);

const SPACE = `apiVersion: backstage.io/v1alpha1
kind: Group
metadata:
  name: orchid-developers
spec:
  type: role
  children: []
  members: [dev1]
---
apiVersion: backstage.io/v1alpha1
kind: Group
metadata:
  name: orchid-viewers
spec:
  type: role
  children: []
  members: []
---
apiVersion: backstage.io/v1alpha1
kind: Group
metadata:
  name: orchid-maintainers
spec:
  type: role
  children: []
  members: []
`;
const ORG = 'apiVersion: backstage.io/v1alpha1\nkind: User\nmetadata:\n  name: dev1\nspec:\n  memberOf: []\n';

beforeEach(() => jest.clearAllMocks());

describe('addMember', () => {
  it('new user: catalog user + role in one commit, then the GitHub team (org member)', async () => {
    files({ 'everesto-catalog/spaces/orchid.yaml': SPACE, 'everesto-catalog/platform/org.yaml': ORG });
    ghAnswers({ 'GET /users/NewBie': { json: { login: 'NewBie', id: 9 } }, 'GET /orgs/Everesto-Inc/teams/orchid-developers': { json: { id: 5 } },
      'GET /orgs/Everesto-Inc/members/newbie': { status: 204 }, 'PUT /orgs/Everesto-Inc/teams/orchid-developers/memberships/newbie': {} });
    const out = await addMember(config, 'orchid', ['developers'], 'NewBie', 'n@x.io', 'New Bie', 'jacer7');
    expect(out).toEqual({ user: 'newbie', warn: [], done: ['user newbie created in the catalog', 'newbie added as developers of orchid', 'GitHub team orchid-developers'] });
    const commitFiles = m(manage.commit).mock.calls[0][3];
    expect(commitFiles.map((f: any) => f.path)).toEqual(['platform/org.yaml', 'spaces/orchid.yaml']);
    expect(commitFiles[0].content).toContain('n@x.io');
    expect(commitFiles[1].content).toMatch(/newbie/);
  });
  it('not an org member yet: invitation with the existing teams; pending / failing invitations warn', async () => {
    files({ 'everesto-catalog/spaces/orchid.yaml': SPACE, 'everesto-catalog/platform/org.yaml': ORG });
    const base = { 'GET /users/dev2': { json: { login: 'dev2', id: 7 } }, 'GET /orgs/Everesto-Inc/teams/orchid-developers': { json: { id: 5 } } };
    ghAnswers({ ...base, 'POST /orgs/Everesto-Inc/invitations': {} });
    expect((await addMember(config, 'orchid', ['developers'], 'dev2', undefined, undefined, 'x')).done).toContain('GitHub invitation to Everesto-Inc (teams orchid-developers) — they accept it by email');
    ghAnswers({ ...base, 'POST /orgs/Everesto-Inc/invitations': { status: 422 } });
    expect((await addMember(config, 'orchid', ['developers'], 'dev2', undefined, undefined, 'x')).warn[0]).toMatch(/already pending/);
    ghAnswers({ ...base, 'POST /orgs/Everesto-Inc/invitations': { status: 500 } });
    expect((await addMember(config, 'orchid', ['developers'], 'dev2', undefined, undefined, 'x')).warn[0]).toBe('GitHub invitation: HTTP 500');
  });
  it('viewers need no GitHub access; a missing team is created later by the sync; nothing to do = no commit', async () => {
    files({ 'everesto-catalog/spaces/orchid.yaml': SPACE, 'everesto-catalog/platform/org.yaml': ORG });
    ghAnswers({ 'GET /users/dev1': { json: { login: 'dev1', id: 3 } } });
    expect((await addMember(config, 'orchid', ['viewers'], 'dev1', undefined, undefined, 'x')).warn).toEqual(['viewers need no GitHub access (public repos) — no org invitation sent']);
    expect(await addMember(config, 'orchid', ['developers'], 'dev1', undefined, undefined, 'x')).toEqual({ done: ['dev1 already has developers in orchid'], warn: [] });
    ghAnswers({ 'GET /users/dev1': { json: { login: 'dev1', id: 3 } }, 'GET /orgs/Everesto-Inc/members/dev1': { status: 204 } });
    const out = await addMember(config, 'orchid', ['maintainers', 'developers'], 'dev1', undefined, undefined, 'x');
    expect(out.warn).toEqual(['already developers — unchanged', expect.stringMatching(/team orchid-maintainers does not exist yet/)]);
  });
  it('unknown GitHub user / unknown space', async () => {
    ghAnswers({});
    await expect(addMember(config, 'orchid', ['developers'], 'ghost', undefined, undefined, 'x')).rejects.toMatchObject({ status: 404 });
    ghAnswers({ 'GET /users/dev1': { json: { login: 'dev1', id: 3 } } });
    files({});
    await expect(addMember(config, 'lotus', ['developers'], 'dev1', undefined, undefined, 'x')).rejects.toMatchObject({ status: 404 });
  });
});

describe('removeMember', () => {
  it('removes the role in the catalog + the GitHub team; not a member = nothing to do', async () => {
    files({ 'everesto-catalog/spaces/orchid.yaml': SPACE });
    ghAnswers({ 'DELETE /orgs/Everesto-Inc/teams/orchid-developers/memberships/dev1': {} });
    expect((await removeMember(config, 'orchid', 'developers', 'DEV1', 'x')).done).toEqual(['dev1 removed from orchid-developers', 'removed from GitHub team orchid-developers']);
    expect(m(manage.commit).mock.calls[0][3][0].content).not.toMatch(/dev1/);
    expect((await removeMember(config, 'orchid', 'viewers', 'dev1', 'x')).done).toEqual(['dev1 was not viewers of orchid']);
    files({});
    await expect(removeMember(config, 'lotus', 'viewers', 'dev1', 'x')).rejects.toMatchObject({ status: 404 });
  });
});

describe('pipelineInsights', () => {
  const now = new Date().toISOString();
  const R = '/repos/Everesto-Inc/app';
  const gh = (over: Record<string, Answer> = {}) => ghAnswers({
    [`GET ${R}/actions/runs/42/jobs`]: { json: { jobs: [{ steps: [{ name: 'Lint code', conclusion: 'success' }, { name: 'Secrets in code (Gitleaks)', conclusion: 'failure' }] }] } },
    [`GET ${R}/actions/runs`]: { json: { workflow_runs: [
      { id: 42, name: 'CI', head_branch: 'main', status: 'completed', conclusion: 'failure', head_sha: 'aaaaaaa1', event: 'push', created_at: now, html_url: 'u', display_title: 't' },
      { id: 41, name: 'CI', head_branch: 'main', status: 'completed', conclusion: 'success', head_sha: 'bbbbbbb1', event: 'push', created_at: now, html_url: 'u2', display_title: 't2' },
      { id: 40, name: 'Docs', head_branch: 'main', status: 'completed' }] } },
    [`GET ${R}/commits?sha=main`]: { json: [{ sha: 'aaaaaaa1', commit: { message: 'fix', committer: { date: now }, author: { name: 'J' } }, html_url: 'c' }] },
    [`GET ${R}/pulls?state=open`]: { json: [{ number: 1, title: 'pr', user: { login: 'dev1' }, created_at: now, html_url: 'p', draft: false }] },
    [`GET ${R}/languages`]: { json: { TypeScript: 300, Shell: 100 } },
    [`GET ${R}-gitops/commits?path=apps/dev`]: { json: [{ commit: { message: 'dev: image → sha-bbbbbbb\n\nmore', committer: { date: now } }, html_url: 'g' }] },
    [`GET ${R}`]: { json: { default_branch: 'main', html_url: 'https://github.com/Everesto-Inc/app', stargazers_count: 0 } },
    ...over,
  });
  it('combines CI runs, scanners, code stats, deployed tags, ArgoCD and SonarQube', async () => {
    gh();
    files({ 'app-gitops/apps/dev/kustomization.yaml': 'kind: Kustomization\nimages:\n  - name: x\n    newTag: sha-bbbbbbb\n' });
    fakeNet([{ url: '/api/measures/component', body: { component: { measures: [{ metric: 'alert_status', value: 'OK' }, { metric: 'new_coverage', period: { value: '81.0' } }] } } },
      { url: '/api/project_analyses/search', body: { analyses: [{ date: now }] } }]);
    const d: any = await pipelineInsights(config, 'app', 'app');
    expect(d.exists).toBe(true);
    expect(d.failedStep).toBe('Secrets in code (Gitleaks)');
    expect(d.scanners).toMatchObject({ lint: 'success', gitleaks: 'failure' });
    expect(d.envs.dev).toMatchObject({ tag: 'sha-bbbbbbb', message: 'dev: image → sha-bbbbbbb' });
    expect(d.lastDeploy.url).toBe('g');
    expect(d.argo.dev).toEqual({ exists: true, sync: 'Synced' });
    expect(d.images.map((i: any) => i.tag)).toEqual(['sha-bbbbbbb']);
    expect(d.commitsPerDay.reduce((n: number, x: any) => n + x.count, 0)).toBe(1);
    expect(d.code.languages).toEqual([{ name: 'TypeScript', pct: 75 }, { name: 'Shell', pct: 25 }]);
    expect(d.sonar).toMatchObject({ exists: true });
    expect(d.gitopsRepo).toBe('https://github.com/Everesto-Inc/app-gitops');
  });
  it('a platform deployment (Helm, prod only) reads its tag from the values', async () => {
    gh({ [`GET ${R}-gitops/commits?path=apps/prod`]: { json: [{ commit: { message: 'chore: backstage image → sha-ccccccc', committer: { date: now } }, html_url: 'g2' }] } });
    files({ 'app-gitops/deployment.json': '{"platform":{"envs":["prod"],"helmValues":"apps/prod/values.yaml","argocdApps":{"prod":"prod-backstage"}}}',
      'app-gitops/apps/prod/values.yaml': 'backstage:\n  backstage:\n    image:\n      tag: "sha-ccccccc"\n' });
    const d: any = await pipelineInsights(config, 'app');
    expect(d.envs).toEqual({ prod: expect.objectContaining({ tag: 'sha-ccccccc' }) });
    expect(k8s.argoApp).toHaveBeenCalledWith('prod-backstage');
    expect(d.lastDeploy.url).toBe('g2');
    expect(d.sonar).toEqual({ exists: false });
  });
  it('explains GitHub problems; no CI yet; SonarQube missing project / errors', async () => {
    gh({ [`GET ${R}`]: { status: 404 } });
    expect(await pipelineInsights(config, 'app')).toMatchObject({ exists: false, problem: expect.any(String) });
    gh({ [`GET ${R}`]: { status: 503 } });
    expect(((await pipelineInsights(config, 'app')) as any).problem).toMatch(/GitHub is having problems/);
    gh({ [`GET ${R}/actions/runs`]: { status: 404 } });
    files({});
    expect(await pipelineInsights(config, 'app')).toEqual({ exists: false });
    gh();
    fakeNet([{ url: '/api/measures/component', status: 404 }]);
    expect(((await pipelineInsights(config, 'app', 'app')) as any).sonar).toEqual({ exists: false, url: 'https://sonar.test/dashboard?id=app' });
    fakeNet([{ url: '/api/measures/component', status: 401 }]);
    expect(((await pipelineInsights(config, 'app', 'app')) as any).sonar).toMatchObject({ exists: true, error: expect.any(String) });
    expect(((await pipelineInsights(new ConfigReader({}), 'app', 'app')) as any).sonar).toBeUndefined();
  });
});
