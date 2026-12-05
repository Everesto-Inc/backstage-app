import { docs } from './everestoYaml';
import { readFile } from './everestoManage';

/**
 * How an application is deployed — read from <app>-gitops/deployment.json (written by Create deployment).
 *
 * A tenant app follows the naming rules: environments dev + prod, ArgoCD app <env>-<app>, namespace <env>-<nsKey>,
 * kustomize in apps/<env>/, Infisical project <space>-<app>-gitops, manual sync.
 *
 * A PLATFORM deployment (Backstage itself, backstage-app-gitops) states its exceptions in a `platform` block:
 *
 *   "platform": { "envs": ["prod"], "helmValues": "apps/prod/values.yaml", "argocdApps": { "prod": "prod-backstage" },
 *                 "infisicalProject": "backstage", "secretStore": "infisical-backstage",
 *                 "externalSecret": "backstage-secrets", "deployment": "backstage",
 *                 "autoSync": true }
 *
 * Backstage only READS platform deployments (pods, logs, status, secret names, config, dashboards): they are changed
 * in git and Infisical by platform-team, never by the Deploy / Promote / Secrets / Config / Delete buttons.
 */
export type Env = 'dev' | 'prod';

export type DeployMeta = {
  gitops: string;
  nsKey: string;
  envs: Env[];
  /** a platform deployment: read-only in Backstage, auto-synced by ArgoCD */
  platform: boolean;
  autoSync: boolean;
  /** Helm values file of an env (platform) — undefined: kustomize (apps/<env>/kustomization.yaml + deployment.yaml) */
  helmValues?: (env: Env) => string;
  argoApp: (env: Env) => string;
  namespace: (env: Env) => string;
  /** Infisical project name when it does not follow <space>-<app>-gitops */
  infisicalProject?: string;
  /** ClusterSecretStore of an env (tenant apps: infisical-<app>-<env>) */
  secretStore: (env: Env) => string;
  /** ExternalSecret + Deployment names in the namespace (tenant apps: the app name) */
  externalSecret: string;
  deployment: string;
  raw: Record<string, unknown>;
};

const ENVS: Env[] = ['dev', 'prod'];
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

/** Pure: deployment.json text → how the app is deployed (missing / invalid file = tenant defaults). */
export function parseDeployMeta(repo: string, project: string, text: string | undefined): DeployMeta {
  let raw: Record<string, any> = {};
  try { raw = JSON.parse(text ?? '{}') ?? {}; } catch { raw = {}; }
  const nsKey = String(raw.nsKey ?? project);
  const p = raw.platform && typeof raw.platform === 'object' ? raw.platform : undefined;
  const envs = (Array.isArray(p?.envs) ? p.envs : ENVS).filter((e: unknown): e is Env => ENVS.includes(e as Env));
  const argo = (p?.argocdApps ?? {}) as Record<string, unknown>;
  const values = str(p?.helmValues);
  return {
    gitops: `${repo}-gitops`,
    nsKey,
    envs: envs.length ? envs : ENVS,
    platform: !!p,
    autoSync: !!p?.autoSync,
    helmValues: values ? env => values.replace(/\/(dev|prod)\//, `/${env}/`) : undefined,
    argoApp: env => str(argo[env]) ?? `${env}-${repo}`,
    namespace: env => `${env}-${nsKey}`,
    infisicalProject: str(p?.infisicalProject),
    secretStore: env => str(p?.secretStore) ?? `infisical-${repo}-${env}`,
    externalSecret: str(p?.externalSecret) ?? repo,
    deployment: str(p?.deployment) ?? repo,
    raw,
  };
}

export async function deployMeta(token: string, repo: string, project: string): Promise<DeployMeta> {
  return parseDeployMeta(repo, project, await readFile(token, `${repo}-gitops`, 'deployment.json'));
}

/** Is the env configured in git? (kustomization.yaml, or the Helm values of a platform deployment) */
export async function envConfigured(token: string, meta: DeployMeta, env: Env) {
  const path = meta.helmValues?.(env) ?? `apps/${env}/kustomization.yaml`;
  return (await readFile(token, meta.gitops, path)) !== undefined;
}

/** Pure: image tag in Helm values (official Backstage chart: backstage.backstage.image.tag, or backstage.image.tag). */
export function helmTag(text: string | undefined): string | undefined {
  const v = docs(text)[0];
  const t = v?.backstage?.backstage?.image?.tag ?? v?.backstage?.image?.tag ?? v?.image?.tag;
  return t === undefined ? undefined : String(t);
}

/** Pure: plain env vars in Helm values (extraEnvVars with a literal value — secrets come from the secret). */
export function helmConfigEnv(text: string | undefined): { name: string; value: string }[] {
  const v = docs(text)[0];
  const list = v?.backstage?.backstage?.extraEnvVars ?? v?.backstage?.extraEnvVars ?? [];
  return (Array.isArray(list) ? list : [])
    .filter((x: any) => x && typeof x.name === 'string' && x.value !== undefined)
    .map((x: any) => ({ name: String(x.name), value: String(x.value) }));
}
