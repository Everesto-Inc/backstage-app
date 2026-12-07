import { baseRepo, parseRegistry, setRegistryEntry } from './everestoRegistry';
import { ciAnnotations, guardEntity, repoOfTarget, typeFromCi, typeIsChecked } from './everestoCatalogGuard';

const REG = `# Which DevOps Space owns which repository — written by Backstage only.
apps:
  python-backend: orchid   # first app
  loop: loop
`;

describe('app registry', () => {
  it('reads repo → space, ignores junk', () => {
    expect(parseRegistry(REG)).toEqual({ 'python-backend': 'orchid', loop: 'loop' });
    expect(parseRegistry('apps:\n  "Bad Name": x\n  ok: "../etc"\n')).toEqual({});
    expect(parseRegistry(undefined)).toEqual({});
  });
  it('adds / removes an entry, comments kept', () => {
    const added = setRegistryEntry(REG, 'java-api', 'lily');
    expect(parseRegistry(added)).toEqual({ 'python-backend': 'orchid', loop: 'loop', 'java-api': 'lily' });
    expect(added).toContain('# first app');
    expect(parseRegistry(setRegistryEntry(added, 'java-api', undefined))).toEqual(parseRegistry(REG));
  });
  it('the -gitops twin belongs to the same space', () => {
    expect(baseRepo('python-backend-gitops')).toBe('python-backend');
  });
});

describe('catalog guard', () => {
  const registry = { 'python-backend': 'orchid' };
  const app = (system: string, kind = 'Component') => ({ apiVersion: 'backstage.io/v1alpha1', kind, metadata: { name: 'python-backend' }, spec: { type: 'service', owner: system, system } });

  it('ATTACK: a repo claiming another space is put back into its registered space', () => {
    const out = guardEntity(app('lily'), repoOfTarget('https://github.com/Everesto-Inc/python-backend/blob/main/catalog-info.yaml'), registry);
    expect(out.entity.spec?.system).toBe('orchid');
    expect(out.entity.spec?.owner).toBe('orchid');
    expect(out.changedFrom).toBe('lily');
  });
  it('the -gitops Resource in the same file follows the app', () => {
    expect(guardEntity(app('lily', 'Resource'), 'python-backend', registry).entity.spec?.system).toBe('orchid');
  });
  it('honest entities and the platform catalog are untouched', () => {
    expect(guardEntity(app('orchid'), 'python-backend', registry).changedFrom).toBeUndefined();
    expect(guardEntity(app('backstage'), 'everesto-catalog', registry).entity.spec?.system).toBe('backstage');
    expect(guardEntity({ ...app('lily'), kind: 'Group' }, 'python-backend', registry).entity.spec?.system).toBe('lily');
  });
  it('repo from location target', () => {
    expect(repoOfTarget('https://github.com/Everesto-Inc/Python-Backend/tree/main/catalog-info.yaml')).toBe('python-backend');
    expect(repoOfTarget('https://github.com/someone-else/x/blob/main/catalog-info.yaml')).toBeUndefined();
  });
});

describe('catalog guard — the CI file decides the type (repos evolve)', () => {
  const loopCi = 'jobs:\n  loop:\n    uses: Everesto-Inc/loop/.github/workflows/pipeline.yml@abc # v1.2.0\n';
  it.each([
    ['repository', loopCi, 'service'],             // Loop CI added later → now a pipeline (Create deployment finds it)
    [undefined, loopCi, 'service'],
    ['service', loopCi, 'service'],                 // already right → unchanged
    ['website', loopCi, 'website'],                 // a pipeline of another kind stays as it is
    ['service', null, 'repository'],                // CI removed → repository only
    ['service', 'on: push\njobs: {}', 'service'],  // some other CI → leave it to the catalog-info.yaml
    ['repository', undefined, 'repository'],        // GitHub unreachable → never change on a guess
    ['documentation', null, 'documentation'],
  ])('%s + ci %j → %s', (current, ci, want) => expect(typeFromCi(current as string | undefined, ci as string | null | undefined)).toBe(want));

  it('applies only to a registered tenant app\'s own CI component', () => {
    const reg = { heritage: 'daisy' };
    const comp = (annotations?: Record<string, string>) => ({ apiVersion: 'backstage.io/v1alpha1', kind: 'Component', metadata: { name: 'heritage', annotations }, spec: { type: 'repository' } });
    expect(typeIsChecked(comp(), 'heritage', reg)).toBe(true);
    expect(typeIsChecked(comp(), 'heritage-gitops', reg)).toBe(false);                     // the gitops twin
    expect(typeIsChecked(comp(), 'loop', reg)).toBe(false);                                // not a registered app
    expect(typeIsChecked(comp({ 'everesto.live/protected': 'true' }), 'heritage', reg)).toBe(false);
    expect(typeIsChecked({ ...comp(), kind: 'Resource' }, 'heritage', reg)).toBe(false);
  });
});

describe('catalog guard — the CI file decides the tool icons', () => {
  const ci = (switches: string) => `jobs:\n  loop:\n    uses: Everesto-Inc/loop/.github/workflows/pipeline.yml@${'a'.repeat(40)} # v1.2.0\n    with:\n      stack: docker\n${switches}`;
  it('Loop CI → its tools, from its switches (heritage: CI added by hand, no annotations yet)', () => {
    const a = ciAnnotations('heritage', ci('      tests: true\n      lint: true\n      semgrep: true\n      sonarqube: false\n'), { 'github.com/project-slug': 'Everesto-Inc/heritage' });
    expect(a).toEqual({
      'github.com/project-slug': 'Everesto-Inc/heritage',
      'everesto.live/ci-workflow': 'ci.yml', 'everesto.live/image': 'ghcr.io/everesto-inc/heritage', 'everesto.live/loop': 'v1.2.0',
      'everesto.live/gitleaks': 'on', 'everesto.live/trivy': 'on', 'everesto.live/tests': 'on', 'everesto.live/lint': 'on', 'everesto.live/semgrep': 'on',
    });
  });
  it('switches off → shown as off; SonarQube on → its key (an existing key is kept)', () => {
    const a = ciAnnotations('app', ci('      tests: false\n      semgrep: false\n      sonarqube: true\n'))
    expect([a['everesto.live/tests'], a['everesto.live/semgrep'], a['sonarqube.org/project-key']]).toEqual(['off', 'off', 'app']);
    expect(ciAnnotations('app', ci('      sonarqube: true\n'), { 'sonarqube.org/project-key': 'custom' })['sonarqube.org/project-key']).toBe('custom');
  });
  it('CI removed → CI tools removed, other annotations kept; GitHub unknown or other CI → unchanged', () => {
    const cur = { 'github.com/project-slug': 'x', 'everesto.live/semgrep': 'on', 'everesto.live/image': 'img' };
    expect(ciAnnotations('app', null, cur)).toEqual({ 'github.com/project-slug': 'x' });
    expect(ciAnnotations('app', undefined, cur)).toBe(cur);
    expect(ciAnnotations('app', 'on: push\njobs: {}', cur)).toBe(cur);
  });
});
