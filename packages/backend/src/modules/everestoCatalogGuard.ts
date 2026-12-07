/**
 * Catalog guard: an application's DevOps Space comes from the app registry (everestoRegistry), never from the
 * repo's own catalog-info.yaml. Entities read from a tenant repo (github.com/Everesto-Inc/<repo>/…) get
 * spec.system / spec.owner forced to the registered space; a mismatch is logged. The platform catalog
 * (everesto-catalog) is trusted as-is.
 *
 * Its type and its CI tool annotations follow the repo too: a repo evolves ("repository only" today, Loop CI
 * tomorrow), so the CI file decides — .github/workflows/ci.yml using Loop → a pipeline ('service') with the tools its
 * switches turn on (the icons on the app's page); no ci.yml → 'repository', no CI tools. catalog-info.yaml's own
 * values are only the starting point.
 */
import { specText } from './everestoCommon';
import { Entity } from '@backstage/catalog-model';
import { Config } from '@backstage/config';
import { LoggerService, coreServices, createBackendModule } from '@backstage/backend-plugin-api';
import { CatalogProcessor, catalogProcessingExtensionPoint } from '@backstage/plugin-catalog-node';
import { gh, githubToken } from './everestoActions';
import { REGISTRY_REPO, baseRepo, readRegistry } from './everestoRegistry';
import { isLoopV11, loopRef, readSwitches } from './everestoLoop';

/** Pure: repo name from a location target like https://github.com/Everesto-Inc/<repo>/blob/main/catalog-info.yaml */
export function repoOfTarget(target: string): string | undefined {
  return /github\.com\/Everesto-Inc\/([a-z0-9][a-z0-9-]*)\//i.exec(target)?.[1]?.toLowerCase();
}

/** Pure: the entity with its space forced to the registered one (unchanged when not a tenant app). */
export function guardEntity(entity: Entity, repo: string | undefined, registry: Record<string, string>): { entity: Entity; changedFrom?: string } {
  if (!repo || repo === REGISTRY_REPO) return { entity };
  if (entity.kind !== 'Component' && entity.kind !== 'Resource') return { entity };
  const space = registry[baseRepo(repo)];
  const claimed = entity.spec?.system as string | undefined;
  if (!space || claimed === space) return { entity };
  return {
    entity: { ...entity, spec: { ...entity.spec, system: space, owner: space } },
    changedFrom: claimed ?? '(none)',
  };
}

/** Pure: the component type the repo really has. `ci` = the ci.yml text, null = no ci.yml, undefined = unknown
 *  (GitHub error → keep). Loop CI → never 'repository'; no ci.yml → 'repository'. Other CI / docs → unchanged. */
export function typeFromCi(current: string | undefined, ci: string | null | undefined): string | undefined {
  if (ci === undefined || current === 'documentation') return current;
  if (ci === null) return 'repository';
  const loop = /Everesto-Inc\/loop\//.test(ci);
  return loop && (current === 'repository' || !current) ? 'service' : current;
}

/** The CI tool annotations a Loop ci.yml implies (value undefined = the annotation goes away). SonarQube's key is
 *  only added (the project is created by Edit pipeline); a key already set is kept. */
export const CI_TOOL_KEYS = ['everesto.live/ci-workflow', 'everesto.live/image', 'everesto.live/loop', 'everesto.live/gitleaks',
  'everesto.live/trivy', 'everesto.live/tests', 'everesto.live/lint', 'everesto.live/semgrep'] as const;

export function ciAnnotations(repo: string, ci: string | null | undefined, current: Record<string, string> = {}): Record<string, string> {
  if (ci === undefined) return current;                                    // GitHub unknown → unchanged
  const rest = Object.fromEntries(Object.entries(current).filter(([k]) => !(CI_TOOL_KEYS as readonly string[]).includes(k)));
  if (ci === null || !isLoopV11(ci)) return ci === null ? rest : current;  // no CI → no CI tools; other CI → unchanged
  const sw = readSwitches(ci);
  const onOff = (b: boolean | undefined) => (b ? 'on' : 'off');
  const out: Record<string, string> = {
    ...rest,
    'everesto.live/ci-workflow': 'ci.yml',
    'everesto.live/image': `ghcr.io/everesto-inc/${repo}`,
    'everesto.live/loop': loopRef(ci)?.version ?? 'unknown',
    'everesto.live/gitleaks': 'on',                                         // always in Loop
    'everesto.live/trivy': 'on',
    'everesto.live/tests': onOff(sw.tests),
    'everesto.live/lint': onOff(sw.lint),
    'everesto.live/semgrep': onOff(sw.semgrep),
  };
  if (sw.sonarqube && !out['sonarqube.org/project-key']) out['sonarqube.org/project-key'] = repo;
  return out;
}

/** Pure: does the type check apply — a registered tenant app's own CI component (not its -gitops twin, not a
 *  protected platform entity such as Backstage itself)? */
export function typeIsChecked(entity: Entity, repo: string, registry: Record<string, string>): boolean {
  return entity.kind === 'Component' && baseRepo(repo) === repo && !!registry[repo]
    && entity.metadata.annotations?.['everesto.live/protected'] !== 'true';
}

const CI_CACHE_MS = 5 * 60_000;   // the catalog refreshes often — one GitHub call per repo per 5 min is enough

class SpaceGuardProcessor implements CatalogProcessor {
  private readonly ciCache = new Map<string, { at: number; ci: string | null | undefined }>();
  constructor(private readonly config: Config, private readonly logger: LoggerService) {}
  getProcessorName() { return 'EverestoSpaceGuard'; }
  async preProcessEntity(entity: Entity, location: { type: string; target: string }): Promise<Entity> {
    const repo = repoOfTarget(location.target);
    if (!repo || repo === REGISTRY_REPO) return entity;
    let registry: Record<string, string>;
    try { registry = await readRegistry(await githubToken(this.config, 'Everesto-Inc')); } catch { return entity; }
    const out = guardEntity(entity, repo, registry);
    if (out.changedFrom) {
      this.logger.warn(`catalog guard: ${entity.kind} ${entity.metadata.name} in ${repo} claims space ${out.changedFrom}; registry says ${specText(out.entity.spec?.system)} — using the registry`);
    }
    if (!typeIsChecked(out.entity, repo, registry)) return out.entity;
    const ci = await this.ciOf(repo);
    const current = out.entity.spec?.type as string | undefined;
    const type = typeFromCi(current, ci);
    if (type !== current) this.logger.info(`catalog guard: ${repo} is now '${type}' (was '${current}') — its CI file decides`);
    const annotations = ciAnnotations(repo, ci, out.entity.metadata.annotations ?? {});
    return { ...out.entity, metadata: { ...out.entity.metadata, annotations }, spec: { ...out.entity.spec, type } };
  }

  /** The repo's ci.yml (null = none), cached; undefined when GitHub can't be asked (then nothing changes). */
  private async ciOf(repo: string): Promise<string | null | undefined> {
    const hit = this.ciCache.get(repo);
    if (hit && Date.now() - hit.at < CI_CACHE_MS) return hit.ci;
    let ci: string | null | undefined;
    try {
      const r = await gh(await githubToken(this.config, 'Everesto-Inc'), 'GET', `/repos/Everesto-Inc/${repo}/contents/.github/workflows/ci.yml?ref=main`);
      if (r.ok) ci = Buffer.from(r.json.content, 'base64').toString('utf8');
      else if (r.status === 404) ci = null;
    } catch { /* unknown → keep the type */ }
    this.ciCache.set(repo, { at: Date.now(), ci });
    return ci;
  }
}

export const everestoCatalogGuardModule = createBackendModule({
  pluginId: 'catalog',
  moduleId: 'everesto-space-guard',
  register(env) {
    env.registerInit({
      deps: { catalog: catalogProcessingExtensionPoint, config: coreServices.rootConfig, logger: coreServices.logger },
      async init({ catalog, config, logger }) {
        catalog.addProcessor(new SpaceGuardProcessor(config, logger));
      },
    });
  },
});
