import { helmConfigEnv, helmTag, parseDeployMeta } from './everestoDeployMeta';

const BACKSTAGE = JSON.stringify({
  nsKey: 'backstage',
  platform: {
    envs: ['prod'], helmValues: 'apps/prod/values.yaml', argocdApps: { prod: 'prod-backstage' }, infisicalProject: 'backstage',
    secretStore: 'infisical-backstage', externalSecret: 'backstage-secrets', deployment: 'backstage', autoSync: true,
  },
});

describe('parseDeployMeta', () => {
  it('tenant app: the naming convention (dev + prod, <env>-<app>, kustomize, manual sync)', () => {
    const m = parseDeployMeta('agency-backend', 'orchid', JSON.stringify({ nsKey: 'agency' }));
    expect(m).toMatchObject({ gitops: 'agency-backend-gitops', nsKey: 'agency', envs: ['dev', 'prod'], platform: false, autoSync: false,
      externalSecret: 'agency-backend', deployment: 'agency-backend', helmValues: undefined, infisicalProject: undefined });
    expect([m.argoApp('dev'), m.namespace('prod'), m.secretStore('dev')]).toEqual(['dev-agency-backend', 'prod-agency', 'infisical-agency-backend-dev']);
  });
  it('no or broken deployment.json → tenant defaults, the space as namespace key', () => {
    for (const text of [undefined, '{oops']) {
      const m = parseDeployMeta('app', 'orchid', text);
      expect([m.platform, m.nsKey, m.namespace('dev')]).toEqual([false, 'orchid', 'dev-orchid']);
    }
  });
  it('platform deployment (Backstage itself): its own names, prod only, Helm, auto-sync', () => {
    const m = parseDeployMeta('backstage-app', 'backstage', BACKSTAGE);
    expect(m).toMatchObject({ gitops: 'backstage-app-gitops', envs: ['prod'], platform: true, autoSync: true,
      infisicalProject: 'backstage', externalSecret: 'backstage-secrets', deployment: 'backstage' });
    expect([m.argoApp('prod'), m.namespace('prod'), m.secretStore('prod'), m.helmValues?.('prod')])
      .toEqual(['prod-backstage', 'prod-backstage', 'infisical-backstage', 'apps/prod/values.yaml']);
  });
  it('ignores unknown environments', () => {
    expect(parseDeployMeta('a', 's', JSON.stringify({ platform: { envs: ['staging', 'prod'] } })).envs).toEqual(['prod']);
    expect(parseDeployMeta('a', 's', JSON.stringify({ platform: { envs: ['staging'] } })).envs).toEqual(['dev', 'prod']);
  });
});

const VALUES = `backstage:
  backstage:
    image:
      repository: everesto-inc/backstage
      tag: "sha-1234567"
    extraEnvVars:
      - name: POSTGRES_PORT
        value: "5432"
      - name: FROM_SECRET
        valueFrom: { secretKeyRef: { name: x, key: y } }
`;

describe('Helm values (official Backstage chart)', () => {
  it('reads the image tag', () => {
    expect(helmTag(VALUES)).toBe('sha-1234567');
    expect(helmTag('image: { tag: v1 }')).toBe('v1');
    expect(helmTag(undefined)).toBeUndefined();
  });
  it('lists plain env vars only (valueFrom = secret, not config)', () => {
    expect(helmConfigEnv(VALUES)).toEqual([{ name: 'POSTGRES_PORT', value: '5432' }]);
    expect(helmConfigEnv('backstage: {}')).toEqual([]);
  });
});
