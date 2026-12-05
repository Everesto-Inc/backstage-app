/**
 * Loop v1.1 — an app's ci.yml is ONE call of Everesto-Inc/loop/.github/workflows/pipeline.yml with switches.
 * Pure functions (no I/O): generate the file, read the switches, flip one switch. Tested in everestoLoop.test.ts.
 *
 *   jobs:
 *     loop:
 *       uses: Everesto-Inc/loop/.github/workflows/pipeline.yml@<sha> # v1.1.0
 *       with:
 *         stack: python
 *         tests: true
 *         semgrep: false
 *         sonarqube: true
 *         trivy: enforce
 *
 * v1.0 pipelines (stage by stage) keep working — everestoManage edits those the old way.
 */
import { err } from './everestoCommon';

/** The Loop release new and imported pipelines use — bump with each Loop release. */
export const LOOP = { sha: 'ca1bb3ae15c896b0dfd8fd53f808eb8ee8f49390', version: 'v1.2.0' } as const;

export type Stack = 'python' | 'java' | 'docker';
export const STACKS: Stack[] = ['python', 'java', 'docker'];
export type Trivy = 'enforce' | 'report';
export type Switches = { tests: boolean; lint?: boolean; semgrep: boolean; sonarqube: boolean; trivy: Trivy };
type BoolSwitch = 'tests' | 'lint' | 'semgrep' | 'sonarqube';

const USES = /uses: Everesto-Inc\/loop\/\.github\/workflows\/pipeline\.yml@([0-9a-f]{40}) # (\S+)/;
export const isLoopV11 = (ci: string | undefined) => !!ci && USES.test(ci);
export const loopRef = (ci: string) => {
  const m = USES.exec(ci);
  return m ? { sha: m[1], version: m[2] } : undefined;
};

/** One run per branch: a newer push cancels the older run — pull requests and main alike (Loop v1.2). */
const ONE_RUN_PER_BRANCH = '  # one run per branch: a newer push cancels the older run (a cancelled main run publishes nothing; the next one does)\n'
  + '  group: ci-${{ github.ref }}';
const DOCS_ONLY = "paths-ignore: ['docs/**', 'mkdocs.yml', 'catalog-info.yaml', '*.md']";

/**
 * Pure: bring an existing v1.1.x ci.yml up to the current release — run by Edit pipeline on every save.
 *   - `secrets: inherit` → only SONAR_TOKEN (Semgrep: yaml.github-actions.security.secrets-inherit)
 *   - one run per branch: a newer push cancels the older one (pull requests and main)
 *   - pull requests that only touch docs start no run (like pushes)
 *   - Loop v1.<old> → LOOP within the same major (v1.1 → v1.2 is compatible: new inputs only)
 */
export function normalizeCi(ciIn: string) {
  let ci = ciIn;
  const done: string[] = [];
  if (/^ {4}secrets: inherit *$/m.test(ci)) {
    ci = ci.replace(/^ {4}secrets: inherit *$/m, '    secrets:\n      SONAR_TOKEN: ${{ secrets.SONAR_TOKEN }}   # only what Loop needs — never `inherit` (least privilege)');
    done.push('pass only SONAR_TOKEN to Loop (no more `secrets: inherit`)');
  }
  const perCommit = /^ {2}# pull requests: a newer push cancels the older run · main: every commit finishes.*\n {2}group: ci-\$\{\{ github\.event_name == 'pull_request' && github\.ref \|\| github\.sha \}\} *$/m;
  if (perCommit.test(ci)) {
    ci = ci.replace(perCommit, ONE_RUN_PER_BRANCH);
    done.push('a new push cancels the running pipeline (main too)');
  }
  const prWithoutFilter = /^ {2}pull_request: *\n(?! {4}paths-ignore)/m;
  if (prWithoutFilter.test(ci) && /^ {4}paths-ignore: \['docs\/\*\*'/m.test(ci)) {
    ci = ci.replace(prWithoutFilter, `  pull_request:\n    ${DOCS_ONLY}\n`);
    done.push('pull requests that only change docs start no pipeline');
  }
  const ref = loopRef(ci);
  if (ref && ref.sha !== LOOP.sha && compatible(ref.version)) {
    ci = ci.replace(USES, `uses: Everesto-Inc/loop/.github/workflows/pipeline.yml@${LOOP.sha} # ${LOOP.version}`);
    done.push(`Loop ${ref.version} → ${LOOP.version}`);
  }
  return { ci, done };
}

/** Pure: an older release of the same major (e.g. v1.1.2 while LOOP is v1.2.0) — inputs only ever get added. */
function compatible(version: string) {
  const [maj, min, patch] = version.replace(/^v/, '').split('.').map(Number);
  const [lMaj, lMin, lPatch] = LOOP.version.replace(/^v/, '').split('.').map(Number);
  if (maj !== lMaj || min < 1) return false;   // v1.0 = stage by stage, another file
  return min < lMin || (min === lMin && patch < lPatch);
}

/** Free GitHub arm64 runners are for public repos only — private repos build arm64 with QEMU on x86. */
export const runnerFor = (isPublic: boolean) => (isPublic ? 'ubuntu-24.04-arm' : 'ubuntu-latest');

/** The whole ci.yml of an application on Loop v1.1. */
/** Pure: the `test-command:` of an existing Loop ci.yml (kept when a repo is (re)imported). */
export function testCommandOf(ci: string | undefined): string | undefined {
  // line scan (no backtracking regex): exactly 6 spaces of indent, then the key
  const line = ci?.split('\n').find(l => l.startsWith('      test-command:'));
  const value = line?.slice('      test-command:'.length).trim();
  return value || undefined;
}

export function ciYml(repo: string, stack: Stack, sw: Switches, runner: string, testCommand?: string) {
  return `# CI for ${repo} — managed by Backstage (Edit pipeline flips the switches below), built on Loop.
# Every run ends with a scanned linux/arm64 image: ghcr.io/everesto-inc/${repo} (pushed from main only).
# Gitleaks, Trivy scans and the image build always run. Add own jobs below with \`needs: loop\`.
name: CI

on:
  push:
    branches: [main]
    paths-ignore: ['docs/**', 'mkdocs.yml', 'catalog-info.yaml', '*.md']   # docs/settings only → no rebuild
  pull_request:
    paths-ignore: ['docs/**', 'mkdocs.yml', 'catalog-info.yaml', '*.md']
  workflow_dispatch:

concurrency:
  # one run per branch: a newer push cancels the older run (a cancelled main run publishes nothing; the next one does)
  group: ci-\${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  loop:
    uses: Everesto-Inc/loop/.github/workflows/pipeline.yml@${LOOP.sha} # ${LOOP.version}
    with:
      stack: ${stack}
      runner: ${runner}
      tests: ${sw.tests}
${testCommand ? `      test-command: ${testCommand}\n` : ''}      lint: ${sw.lint ?? false}
      semgrep: ${sw.semgrep}
      sonarqube: ${sw.sonarqube}
      trivy: ${sw.trivy}
    secrets:
      SONAR_TOKEN: \${{ secrets.SONAR_TOKEN }}   # only what Loop needs — never \`inherit\` (least privilege)
    permissions:
      contents: read
      packages: write        # push + keep the last 5 images in ghcr.io
`;
}

/** `      <key>: <value>` of the Loop call — one literal regex per known key (no regex built from input). */
const LINE: Record<BoolSwitch | 'trivy' | 'stack', RegExp> = {
  stack: /^( {6})stack: *(\S+) *$/m,
  tests: /^( {6})tests: *(\S+) *$/m,
  lint: /^( {6})lint: *(\S+) *$/m,
  semgrep: /^( {6})semgrep: *(\S+) *$/m,
  sonarqube: /^( {6})sonarqube: *(\S+) *$/m,
  trivy: /^( {6})trivy: *(\S+) *$/m,
};
const lineRe = (key: keyof typeof LINE) => LINE[key];

/** Current switches of a v1.1 ci.yml (missing key = Loop's default). */
export function readSwitches(ci: string): Switches {
  const get = (k: keyof typeof LINE) => lineRe(k).exec(ci)?.[2];
  return {
    tests: get('tests') !== 'false',
    lint: get('lint') === 'true',
    semgrep: get('semgrep') === 'true',
    sonarqube: get('sonarqube') === 'true',
    trivy: get('trivy') === 'report' ? 'report' : 'enforce',
  };
}

/** ci.yml with one switch set (added under `stack:` when missing). Everything else untouched. */
export function setSwitch(ci: string, key: BoolSwitch | 'trivy', value: boolean | Trivy): string {
  if (!isLoopV11(ci)) throw err(409, 'pipeline is not on Loop v1.1 — upgrade it first');
  const re = lineRe(key);
  if (re.test(ci)) return ci.replace(re, `$1${key}: ${value}`);
  const stack = lineRe('stack');
  if (!stack.test(ci)) throw err(409, 'ci.yml was changed by hand (no `stack:` in the Loop call) — edit it by hand');
  return ci.replace(stack, m => `${m}\n      ${key}: ${value}`);
}

/** Pure: the default Dependabot config for a stack (plus Docker + GitHub Actions updates).
 *  `npm`: the repo has a package.json (e.g. React on stack docker) → npm updates too. */
export function dependabotYml(stack: Stack, opts: { npm?: boolean } = {}) {
  const lang = ({ java: 'maven', python: 'pip' } as Record<string, string | undefined>)[stack] ?? (opts.npm ? 'npm' : undefined);
  return `version: 2
updates:
${lang ? `  - package-ecosystem: ${lang}
    directory: /
    schedule: { interval: weekly }
    cooldown: { default-days: 7 }   # don't propose versions younger than 7 days
    open-pull-requests-limit: 5
` : ''}  - package-ecosystem: docker
    directory: /
    schedule: { interval: weekly }
    cooldown: { default-days: 7 }
    ignore:   # base images: patch + security only — a new Python / Node / Java version is a deliberate, tested change
      - dependency-name: "*"
        update-types: ["version-update:semver-major", "version-update:semver-minor"]
  - package-ecosystem: github-actions
    directory: /
    schedule: { interval: monthly }
    cooldown: { default-days: 7 }
`;
}
