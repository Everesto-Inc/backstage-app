import { parse } from 'yaml';
import { LOOP, ciYml, dependabotYml, isLoopV11, normalizeCi, readSwitches, runnerFor, setSwitch, testCommandOf } from './everestoLoop';

const SW = { tests: true, lint: false, semgrep: false, sonarqube: true, trivy: 'enforce' as const };

describe('Loop v1.2 ci.yml', () => {
  const ci = ciYml('maas-backend', 'python', SW, runnerFor(true));

  it('is valid YAML calling pipeline.yml at the pinned release with the switches', () => {
    const y = parse(ci);
    expect(y.jobs.loop.uses).toBe(`Everesto-Inc/loop/.github/workflows/pipeline.yml@${LOOP.sha}`);
    expect(y.jobs.loop.with).toEqual({ stack: 'python', runner: 'ubuntu-24.04-arm', tests: true, lint: false, semgrep: false, sonarqube: true, trivy: 'enforce' });
    expect(y.jobs.loop.secrets).toEqual({ SONAR_TOKEN: '${{ secrets.SONAR_TOKEN }}' });
    expect(ci).not.toContain('secrets: inherit');
    expect(y.jobs.loop.permissions).toEqual({ contents: 'read', packages: 'write' });
    expect(isLoopV11(ci)).toBe(true);
  });

  it('keeps GitHub expressions literal', () => {
    expect(ci).toContain('group: ci-${{ github.ref }}');
  });

  it('one run per branch (a new push cancels the old run, main too); docs-only changes start no run', () => {
    const y = parse(ci);
    expect(y.concurrency).toEqual({ group: 'ci-${{ github.ref }}', 'cancel-in-progress': true });
    const docs = ['docs/**', 'mkdocs.yml', 'catalog-info.yaml', '*.md'];
    expect(y.on.push['paths-ignore']).toEqual(docs);
    expect(y.on.pull_request['paths-ignore']).toEqual(docs);
  });

  it('lint is a switch like the others', () => {
    expect(readSwitches(ciYml('a', 'python', { ...SW, lint: true }, 'x')).lint).toBe(true);
    expect(readSwitches(setSwitch(ci, 'lint', true)).lint).toBe(true);
  });

  it('private repos build on x86 (arm runners are free for public repos only)', () => {
    expect(runnerFor(false)).toBe('ubuntu-latest');
  });

  it('reads the switches back', () => {
    expect(readSwitches(ci)).toEqual(SW);
  });

  it('flips one switch and nothing else', () => {
    const next = setSwitch(ci, 'semgrep', true);
    expect(readSwitches(next)).toEqual({ ...SW, semgrep: true });
    expect(next.replace('semgrep: true', 'semgrep: false')).toBe(ci);
    expect(readSwitches(setSwitch(ci, 'trivy', 'report')).trivy).toBe('report');
  });

  it('adds a missing switch under stack:', () => {
    const noTests = ci.replace(/\n {6}tests: true/, '');
    expect(readSwitches(setSwitch(noTests, 'tests', false)).tests).toBe(false);
  });

  it('refuses a v1.0 pipeline', () => {
    expect(() => setSwitch('jobs:\n  guard:\n    uses: Everesto-Inc/loop/.github/workflows/guard.yml@x\n', 'tests', true)).toThrow(/v1.1/);
  });
});

describe('dependabotYml', () => {
  it('has the language ecosystem only when there is one', () => {
    expect(parse(dependabotYml('python')).updates.map((u: any) => u['package-ecosystem'])).toEqual(['pip', 'docker', 'github-actions']);
    expect(parse(dependabotYml('docker')).updates.map((u: any) => u['package-ecosystem'])).toEqual(['docker', 'github-actions']);
  });
  it('adds npm for a Node / React repo on the docker stack (package.json)', () => {
    expect(parse(dependabotYml('docker', { npm: true })).updates.map((u: any) => u['package-ecosystem'])).toEqual(['npm', 'docker', 'github-actions']);
    expect(parse(dependabotYml('java', { npm: true })).updates[0]['package-ecosystem']).toBe('maven'); // the stack's own wins
  });
  it('never proposes a new Python / Node / Java version of a base image', () => {
    const docker = parse(dependabotYml('python')).updates.find((u: any) => u['package-ecosystem'] === 'docker');
    expect(docker.ignore).toEqual([{ 'dependency-name': '*', 'update-types': ['version-update:semver-major', 'version-update:semver-minor'] }]);
  });
});

describe('normalizeCi', () => {
  const OLD = 'e394b20eb4ff123bbb0a9362c5de98d756b32a22';
  const old = ciYml('maas-backend', 'python', SW, 'ubuntu-latest')
    .replace(/ {4}secrets:\n {6}SONAR_TOKEN:.*\n/, '    secrets: inherit\n')
    .replace(`@${LOOP.sha} # ${LOOP.version}`, `@${OLD} # v1.1.0`)
    // a v1.1 file: one run per commit on main, pull requests not filtered, no lint switch
    .replace(/^ {2}# one run per branch.*\n {2}group: .*$/m,
      "  # pull requests: a newer push cancels the older run · main: every commit finishes (each one publishes an image)\n"
      + "  group: ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}")
    .replace(/^ {2}pull_request:\n {4}paths-ignore: .*\n/m, '  pull_request:\n')
    .replace(/^ {6}lint: false\n/m, '');
  it('upgrades a v1.1 file: SONAR_TOKEN only, one run per branch, docs-only PRs skipped, Loop v1.1 → v1.2', () => {
    const r = normalizeCi(old);
    expect(parse(r.ci).jobs.loop.secrets).toEqual({ SONAR_TOKEN: '${{ secrets.SONAR_TOKEN }}' });
    expect(r.ci).toContain(`pipeline.yml@${LOOP.sha} # ${LOOP.version}`);
    expect(r.done).toEqual([
      'pass only SONAR_TOKEN to Loop (no more `secrets: inherit`)',
      'a new push cancels the running pipeline (main too)',
      'pull requests that only change docs start no pipeline',
      `Loop v1.1.0 → ${LOOP.version}`,
    ]);
    expect(r.ci).toBe(ciYml('maas-backend', 'python', SW, 'ubuntu-latest').replace(/^ {6}lint: false\n/m, ''));
    expect(readSwitches(r.ci)).toEqual(SW); // missing lint = off
  });
  it('leaves a current file alone', () => {
    const cur = ciYml('a', 'python', SW, 'ubuntu-latest');
    expect(normalizeCi(cur)).toEqual({ ci: cur, done: [] });
  });
  it('never jumps to another major version, never downgrades', () => {
    for (const v of ['v2.0.0', 'v1.9.0']) {
      const other = ciYml('a', 'python', SW, 'ubuntu-latest').replace(`@${LOOP.sha} # ${LOOP.version}`, `@${'a'.repeat(40)} # ${v}`);
      expect(normalizeCi(other).done).toEqual([]);
    }
  });
});

describe('test-command survives a (re)import', () => {
  const own = ciYml('agency-frontend', 'docker', SW, runnerFor(true), 'bash ci/test.sh   # typecheck + tests');
  it('is read from an existing Loop ci.yml', () => {
    expect(testCommandOf(own)).toBe('bash ci/test.sh   # typecheck + tests');
    expect(testCommandOf(ciYml('x', 'python', SW, runnerFor(true)))).toBeUndefined();
    expect(testCommandOf(undefined)).toBeUndefined();
  });
  it('is written back into the generated ci.yml (valid YAML, right place)', () => {
    const y = parse(ciYml('agency-frontend', 'docker', SW, runnerFor(true), testCommandOf(own)));
    expect(y.jobs.loop.with['test-command']).toBe('bash ci/test.sh');
    expect(Object.keys(y.jobs.loop.with)).toEqual(['stack', 'runner', 'tests', 'test-command', 'lint', 'semgrep', 'sonarqube', 'trivy']);
  });
});
