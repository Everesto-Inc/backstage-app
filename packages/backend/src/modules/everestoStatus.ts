/**
 * everesto status chain — "why is my deployment not running yet?" answered in plain words, per environment.
 *
 *   1 Deployment in git      <repo>-gitops apps/<env>
 *   2 ArgoCD app             <env>-<repo> created by the root app platform-tenants (~3 min after a change)
 *   3 Cluster access         login of identity eso-<repo> in the cluster (ExternalSecret infisical-<repo>-auth)
 *   4 Secret source          ClusterSecretStore infisical-<repo>-<env> valid
 *   5 Synced                 ArgoCD sync is MANUAL by design → "click Sync"
 *   6 App secrets            ExternalSecret <repo> in <env>-<key> → Kubernetes Secret
 *   7 Running                pods ready (crash / OOM / image / capacity explained)
 *   8 Reachable (dev URL)    https://<repo>-dev.everesto.live answers
 *
 * A PLATFORM deployment (Backstage itself — deployment.json `platform` block) differs: its ArgoCD app and secret names
 * are its own, ArgoCD syncs it automatically, and its Infisical login is a plain Secret set up once by platform-team
 * (step 3 is skipped — the secret source being valid proves it).
 *
 * collect() reads (read-only, never secret values); explainStatus() is pure and unit-tested.
 */
import { ArgoStatus, k8sGet } from './everestoK8s';

export type StepState = 'ok' | 'wait' | 'fail' | 'off' | 'unknown';
export type FixAction = 'renew-access' | 'argocd-sync' | 'logs' | 'edit-deployment' | 'secrets' | 'promote';
export type Step = {
  id: string;
  title: string;
  state: StepState;
  detail: string;
  fix?: { text: string; action?: FixAction; url?: string };
  etaSec?: number; // expected seconds until it moves on by itself
};

type Cond = { ready?: boolean; reason?: string; message?: string; refreshedAt?: string };
export type Raw = {
  env: 'dev' | 'prod';
  repo: string;
  namespace: string;
  clusterReadable: boolean;
  gitConfigured: boolean;                 // apps/<env> exists in <repo>-gitops
  argo?: ArgoStatus;
  access?: Cond | null;                   // null = not found
  store?: Cond | null;
  appSecret?: Cond | null;
  pods?: { phase?: string; ready: boolean; restarts: number; lastTermination?: string }[];
  replicas?: number;
  events?: string[];                      // recent warning messages of the app
  url?: { host: string; status?: number; error?: string };
  now?: number;
  /** platform deployment: its own names + auto-sync (undefined = tenant app, naming convention) */
  platform?: { gitops: string; argoApp: string; store: string; autoSync: boolean };
};

const ARGO_POLL = 180;   // ArgoCD checks git every 3 min
const ESO_REFRESH = 300; // ExternalSecrets refresh every 5 min
const argoUrl = (app: string) => `https://argocd.everesto.live/applications/argocd/${app}`;

const etaFrom = (iso: string | undefined, every: number, now: number) => {
  if (!iso) return every;
  const left = every - Math.round((now - Date.parse(iso)) / 1000);
  return Math.max(15, Math.min(every, left));
};

/** Pure: raw cluster/git state → ordered steps. Everything after the first blocking step is 'off' (not reached yet). */
const gitStep = (r: Raw): Step => {
  const gitops = r.platform?.gitops ?? `${r.repo}-gitops`;
  if (r.gitConfigured) return { id: 'git', title: 'Deployment in git', state: 'ok', detail: `${gitops}/apps/${r.env}` };
  if (r.env === 'prod') return { id: 'git', title: 'Deployment in git', state: 'off', detail: 'No prod yet.', fix: { text: 'Promote to prod creates it (managers).', action: 'promote' } };
  return { id: 'git', title: 'Deployment in git', state: 'fail', detail: `${r.repo}-gitops has no apps/dev.`, fix: { text: 'Delete the deployment and create it again.', action: 'edit-deployment' } };
};

const argoStep = (r: Raw, app: string): Step => {
  if (r.argo?.exists) return { id: 'argo', title: 'ArgoCD app', state: 'ok', detail: app };
  if (r.platform) {
    return { id: 'argo', title: 'ArgoCD app', state: 'fail', detail: `ArgoCD app ${app} does not exist.`,
      fix: { text: `Platform team: kubectl apply -n argocd -f argocd/ in ${r.platform.gitops} (see its docs → Setup).` } };
  }
  return { id: 'argo', title: 'ArgoCD app', state: 'wait', detail: `ArgoCD app ${app} is not created yet. The platform creates it automatically from git.`,
    etaSec: ARGO_POLL, fix: { text: 'Still missing after 5 minutes? Tell the platform team (root app platform-tenants).' } };
};

/** The app's Infisical login in the cluster. */
const accessStep = (r: Raw, now: number): Step => {
  if (r.access === undefined) return { id: 'access', title: 'Cluster access to secrets', state: 'unknown', detail: 'Not readable — platform must apply backstage-k8s-readonly.yaml once.' };
  if (r.access === null) return { id: 'access', title: 'Cluster access to secrets', state: 'wait', etaSec: ARGO_POLL,
    detail: 'The login object is not in the cluster yet — ArgoCD adds it with the app.' };
  if (r.access.ready) return { id: 'access', title: 'Cluster access to secrets', state: 'ok', detail: `identity eso-${r.repo}` };
  return { id: 'access', title: 'Cluster access to secrets', state: 'fail',
    detail: 'The cluster has no working login for this app (never created, or rotated and not picked up yet).',
    fix: { text: 'Click "Renew cluster access" — the cluster picks it up within 5 minutes, nothing to run.', action: 'renew-access' },
    etaSec: etaFrom(r.access.refreshedAt, ESO_REFRESH, now) };
};

const storeStep = (r: Raw): Step => {
  if (r.store === undefined) return { id: 'store', title: 'Secret source', state: 'unknown', detail: 'Not readable yet (see above).' };
  if (r.store === null) return { id: 'store', title: 'Secret source', state: 'wait', etaSec: ARGO_POLL, detail: 'Created by ArgoCD together with the app.' };
  if (r.store.ready) return { id: 'store', title: 'Secret source', state: 'ok', detail: r.platform ? `ClusterSecretStore ${r.platform.store}` : `Infisical ${r.repo}-gitops · ${r.env}` };
  if (r.platform) {
    return { id: 'store', title: 'Secret source', state: 'fail', detail: `ClusterSecretStore ${r.platform.store} is not valid: ${r.store.message ?? r.store.reason ?? 'no message'}`,
      fix: { text: 'Platform team: check the Infisical identity login (Secret in namespace external-secrets) — see the deployment docs → Secrets.' } };
  }
  const loginOk = !!r.access?.ready;
  return { id: 'store', title: 'Secret source', state: loginOk ? 'wait' : 'fail', etaSec: ESO_REFRESH,
    detail: loginOk ? 'Login is there — the source re-checks itself within 5 minutes.' : 'Waits for cluster access (step above).' };
};

/** Every sync is manual. */
const syncStep = (r: Raw, app: string): Step => {
  if (!r.argo?.exists) return { id: 'sync', title: 'Synced to the cluster', state: 'off', detail: 'After the ArgoCD app exists.' };
  if (r.argo.lastSyncPhase === 'Failed' || r.argo.lastSyncPhase === 'Error') {
    return { id: 'sync', title: 'Synced to the cluster', state: 'fail', detail: `Last sync failed: ${r.argo.lastSyncMessage ?? 'no message'}`,
      fix: { text: 'Fix the cause above, then Sync again in ArgoCD.', action: 'argocd-sync', url: argoUrl(app) } };
  }
  if (r.argo.sync === 'Synced') return { id: 'sync', title: 'Synced to the cluster', state: 'ok', detail: `revision ${r.argo.revision ?? '?'}` };
  if (r.platform?.autoSync) {
    return { id: 'sync', title: 'Synced to the cluster', state: 'wait', etaSec: ARGO_POLL, detail: 'A change is in git — ArgoCD syncs it automatically (within ~3 min).' };
  }
  return { id: 'sync', title: 'Synced to the cluster', state: 'wait', detail: 'Changes are waiting in git. Every sync is manual (on purpose).',
    fix: { text: `Open ${app} in ArgoCD → Sync.`, action: 'argocd-sync', url: argoUrl(app) } };
};

const secretsStep = (r: Raw, now: number): Step => {
  if (r.appSecret === undefined) return { id: 'secrets', title: 'App secrets', state: 'unknown', detail: 'Not readable yet — the platform creates the namespace and its read permission with the ArgoCD app (~3 min).' };
  if (r.appSecret === null) return { id: 'secrets', title: 'App secrets', state: 'off', detail: 'Created by the first Sync.' };
  if (r.appSecret.ready) return { id: 'secrets', title: 'App secrets', state: 'ok', detail: 'loaded from Infisical' };
  const blocked = !((r.platform || r.access?.ready) && r.store?.ready);
  if (blocked) {
    return { id: 'secrets', title: 'App secrets', state: 'wait', etaSec: etaFrom(r.appSecret.refreshedAt, ESO_REFRESH, now),
      detail: 'Waits for cluster access + secret source (above), then loads by itself.', fix: undefined };
  }
  return { id: 'secrets', title: 'App secrets', state: 'fail', etaSec: etaFrom(r.appSecret.refreshedAt, ESO_REFRESH, now),
    detail: `Could not load: ${r.appSecret.message ?? r.appSecret.reason ?? 'unknown'}`,
    fix: { text: 'Check the names in the Secrets tab (values set, not CHANGE_ME).', action: 'secrets' } };
};

/** Pods that never started: the events tell why (quota, pod security). */
const blockedRunStep = (r: Raw, pods: unknown[], evAll: string): Step | undefined => {
  if (r.argo?.sync !== 'Synced' || pods.length !== 0) return undefined;
  if (/exceeded quota/i.test(evAll)) {
    return { id: 'run', title: 'Running', state: 'fail', detail: 'No pod could start: the namespace memory budget (quota) is used up.',
      fix: { text: 'Lower memory or replicas in Edit deployment — or ask the platform team for a bigger budget.', action: 'edit-deployment' } };
  }
  if (/violates PodSecurity/i.test(evAll)) {
    return { id: 'run', title: 'Running', state: 'fail', detail: 'Blocked by pod security: privileged / hostPath / hostNetwork are not allowed on the platform.',
      fix: { text: 'Remove those settings from the deployment.', action: 'logs' } };
  }
  return undefined;
};

const runStep = (r: Raw): Step => {
  const pods = r.pods ?? [];
  const ready = pods.filter(p => p.ready).length;
  const evAll = (r.events ?? []).join(' ');
  const blocked = blockedRunStep(r, pods, evAll);
  if (blocked) return blocked;
  if (!r.argo?.exists || r.argo.sync === undefined || pods.length === 0) {
    const synced = r.argo?.sync === 'Synced';
    return { id: 'run', title: 'Running', state: synced ? 'wait' : 'off', detail: synced ? 'Starting…' : 'After Sync.' };
  }
  if (r.replicas !== undefined && ready >= r.replicas && ready > 0) return { id: 'run', title: 'Running', state: 'ok', detail: `${ready}/${r.replicas} ready` };
  const bad = pods.find(p => !p.ready) ?? pods[0];
  return { id: 'run', title: 'Running', ...explainPod(bad, evAll, ready, r.replicas ?? pods.length) };
};

const urlStep = (url: NonNullable<Raw['url']>, running: boolean): Step => {
  if (url.status !== undefined && url.status < 500) return { id: 'url', title: 'Reachable', state: 'ok', detail: `https://${url.host} → HTTP ${url.status}` };
  if (!running) return { id: 'url', title: 'Reachable', state: 'off', detail: 'After the app runs.', fix: undefined };
  return { id: 'url', title: 'Reachable', state: 'fail', detail: `https://${url.host} does not answer (${url.error ?? ['HTTP', url.status].join(' ')}).`,
    fix: { text: 'Check the port in Edit deployment = the port your app listens on.', action: 'edit-deployment' } };
};

export function explainStatus(r: Raw): Step[] {
  const now = r.now ?? Date.now();
  const app = r.platform?.argoApp ?? `${r.env}-${r.repo}`;
  const steps: Step[] = [gitStep(r)];
  if (!r.clusterReadable) {
    steps.push({ id: 'cluster', title: 'Cluster status', state: 'unknown', detail: 'Backstage cannot read the cluster here (local dev) — available in prod.' });
    return steps;
  }
  steps.push(argoStep(r, app), ...(r.platform ? [] : [accessStep(r, now)]), storeStep(r), syncStep(r, app), secretsStep(r, now), runStep(r));
  if (r.url) steps.push(urlStep(r.url, steps.at(-1)?.state === 'ok'));

  // after the first blocking step, later steps are "not reached yet"
  const firstBlock = steps.findIndex(s => s.state === 'fail' || s.state === 'wait');
  return steps.map((s, i) => (firstBlock >= 0 && i > firstBlock && s.state !== 'ok' && s.state !== 'unknown' ? { ...s, state: 'off', fix: undefined, etaSec: undefined } : s));
}

function explainPod(p: { phase?: string; ready: boolean; restarts: number; lastTermination?: string }, ev: string, ready: number, want: number): Omit<Step, 'id' | 'title'> {
  const head = `${ready}/${want} ready`;
  const phase = p.phase ?? '';
  if (phase === 'CreateContainerConfigError' && /secret .* not found/i.test(ev)) {
    return { state: 'wait', detail: `${head} — waiting for the app secrets (step above).` };
  }
  if (phase === 'CreateContainerConfigError') return { state: 'fail', detail: `${head} — the container config is invalid: ${ev.slice(0, 200) || phase}`, fix: { text: 'Open Logs / Warnings in the CD tab.', action: 'logs' } };
  if (phase === 'ImagePullBackOff' || phase === 'ErrImagePull') {
    return { state: 'fail', detail: `${head} — the image cannot be downloaded (deleted, private, or wrong tag).`, fix: { text: 'Deploy a build that exists (Deploy → pick a build).', action: 'edit-deployment' } };
  }
  if (p.lastTermination === 'OOMKilled') {
    return { state: 'fail', detail: `${head} — killed: out of memory.`, fix: { text: 'Raise memory in Edit deployment (or fix a memory leak).', action: 'edit-deployment' } };
  }
  if (phase === 'CrashLoopBackOff' || p.restarts > 2) {
    return { state: 'fail', detail: `${head} — the app crashes on start (${p.restarts} restarts).`, fix: { text: 'Open the logs (Previous logs = the crash).', action: 'logs' } };
  }
  if (phase === 'Pending') {
    const capacity = /Insufficient|didn't match|untolerated|node\(s\)/i.test(ev);
    return capacity
      ? { state: 'fail', detail: `${head} — no node has room (or the tenant node label is missing).`, fix: { text: 'Lower memory/replicas, or ask the platform team for capacity.', action: 'edit-deployment' } }
      : { state: 'wait', detail: `${head} — being scheduled…`, etaSec: 60 };
  }
  if (phase === 'Running' && !p.ready) {
    return { state: 'wait', detail: `${head} — started, health check not passing yet.`, etaSec: 60, fix: { text: 'Stays like this? Health path / port in Edit deployment must match the app.', action: 'edit-deployment' } };
  }
  return { state: 'wait', detail: `${head} — ${phase || 'starting'}…`, etaSec: 60 };
}

const cond = (o: any): Cond | null => {
  if (!o) return null;
  const c = (o.status?.conditions ?? []).find((x: any) => x.type === 'Ready') ?? o.status?.conditions?.[0];
  return { ready: c?.status === 'True', reason: c?.reason, message: c?.message ? String(c.message).slice(0, 200) : undefined, refreshedAt: o.status?.refreshTime ?? c?.lastTransitionTime };
};

/** Read one ESO object: undefined = not allowed to read, null = does not exist. */
async function esoGet(path: string): Promise<Cond | null | undefined> {
  const r = await k8sGet(path);
  if (r.status === 403 || r.status === 0) return undefined;
  if (r.status === 404) return null;
  return cond(r.json);
}

/** Collect the raw state for one environment (read-only). */
export async function collectEsoState(repo: string, env: 'dev' | 'prod', namespace: string,
  names: { store?: string; externalSecret?: string; noAccessObject?: boolean } = {}) {
  const storeName = names.store ?? `infisical-${repo}-${env}`;
  const [access, store, appSecret] = await Promise.all([
    names.noAccessObject ? Promise.resolve(undefined) : esoGet(`/apis/external-secrets.io/v1/namespaces/external-secrets/externalsecrets/infisical-${repo}-auth`),
    esoGet(`/apis/external-secrets.io/v1/clustersecretstores/${storeName}`),
    esoGet(`/apis/external-secrets.io/v1/namespaces/${namespace}/externalsecrets/${names.externalSecret ?? repo}`),
  ]);
  return { access, store, appSecret };
}

/** Does the public dev URL answer? (5 s, any status < 500 counts as reachable) */
export async function probeUrl(host: string) {
  try {
    const res = await fetch(`https://${host}/`, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5000) });
    return { host, status: res.status };
  } catch (e: any) {
    return { host, error: String(e?.cause?.code ?? e?.name ?? e).slice(0, 60) };
  }
}
