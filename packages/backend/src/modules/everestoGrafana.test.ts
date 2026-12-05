import { DASHBOARD_PATH, appDashboard, contentTag, dashboardUid, datasourceBody, orgRoles, spaceNamespaces } from './everestoGrafana';

const space = {
  name: 'orchid',
  members: { developers: ['Nanu'], maintainers: ['babu'], managers: ['adminbob575', 'babu'] },
  viewers: ['vic', 'nanu'],
  ciRepos: [], gitopsRepos: [],
};

describe('Grafana org of a space', () => {
  it('roles: owners Admin, managers/maintainers Editor, developers/viewers Viewer — highest wins, logins lowercase', () => {
    expect(orgRoles(space as any, ['jacer7', 'adminbob575'])).toEqual({
      vic: 'Viewer', nanu: 'Viewer', babu: 'Editor', adminbob575: 'Admin', jacer7: 'Admin',
    });
  });

  it('datasource goes through the label proxy, limited to the space namespaces', () => {
    const d = datasourceBody(['prod-agency', 'dev-agency', 'dev-agency']);
    expect(d.url).toBe('http://prom-label-proxy:8080');
    expect(d.uid).toBe('prometheus');
    expect(d.jsonData).toEqual({ httpMethod: 'GET', customQueryParameters: 'namespace=dev-agency&namespace=prod-agency' });
  });

  it('a space with no namespace sees nothing (never everything)', () => {
    expect(datasourceBody([]).jsonData.customQueryParameters).toBe('namespace=__none__');
  });

  it('namespaces come from the tenant files (ArgoCD Application destinations)', () => {
    const t = 'apiVersion: argoproj.io/v1alpha1\nkind: Application\nmetadata:\n  name: dev-python-backend\nspec:\n  destination:\n    namespace: dev-python\n';
    expect(spaceNamespaces([t, t.replace(/dev-python/g, 'prod-python')])).toEqual(['dev-python', 'prod-python']);
  });
});

describe('app dashboard', () => {
  const d = appDashboard('python-backend', 'python');

  it('uid fits Grafana (≤ 40 chars)', () => {
    expect(d.uid).toBe('app-python-backend');
    expect(dashboardUid('x'.repeat(60))).toHaveLength(40);
  });

  it('environment picker only offers the app namespaces; every panel uses it', () => {
    const v = d.templating.list[0];
    expect(v.definition).toContain('namespace=~"(dev|prod)-python"');
    expect(v).not.toHaveProperty('regex'); // a capture group would turn dev-python into "dev"
    for (const p of d.panels) for (const t of p.targets) expect(t.expr).toContain('namespace="$namespace"');
  });

  it('content tag changes when the file changes', () => {
    expect(contentTag('a')).not.toBe(contentTag('b'));
    expect(contentTag('a')).toMatch(/^git-[0-9a-f]{10}$/);
  });
});

describe('delete dashboard: only grafana/<name>.json', () => {
  it.each(['grafana/dashboard.json', 'grafana/agency.json', 'grafana/my-app_v2.json'])('accepts %s', p => expect(DASHBOARD_PATH.test(p)).toBe(true));
  it.each(['apps/dev/services.yaml', 'grafana/../argocd/argocd.yaml', 'grafana/sub/x.json', 'grafana/README.md', 'grafana/.json', 'grafana/x.json.bak'])(
    'refuses %s', p => expect(DASHBOARD_PATH.test(p)).toBe(false));
});
