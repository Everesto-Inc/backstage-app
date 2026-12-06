/**
 * Deployment screens (CD tab status chain, Config, Monitoring, Secrets) against a fake /api/everesto.
 * Only the edges are faked: the Backstage API hooks, the backend calls and the caller's role in the space.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { renderHook } from '@testing-library/react';
import { EverestoError, friendlyError, useEveresto } from './api';
import { StatusChain, StatusLine, summarize } from './StatusChain';
import { ConfigPanel } from './ConfigPanel';
import { GrafanaManage, GrafanaTab } from './GrafanaTab';
import { SecretsTab } from './SecretsTab';

const mockToast = { post: jest.fn() };
const mockFetch = jest.fn();
let mockRole = { member: true, developer: true, maintainer: true, manager: true, owner: false };
/** backend answers by "METHOD path" (path may end with a query) */
let mockBackend: Record<string, unknown> = {};
const mockCall = jest.fn(async (method: string, path: string, body?: unknown) => {
  const key = Object.keys(mockBackend).find(k => `${method} ${path}`.startsWith(k));
  const v = key ? mockBackend[key] : undefined;
  if (v instanceof Error) throw v;
  return typeof v === 'function' ? (v as (b: unknown) => unknown)(body) : v;
});

jest.mock('@backstage/core-plugin-api', () => ({
  ...jest.requireActual('@backstage/core-plugin-api'),
  useApi: (ref: { id: string }) => ({
    'core.discovery': { getBaseUrl: async () => 'https://bs.test/api/everesto' },
    'core.fetch': { fetch: mockFetch },
  } as Record<string, unknown>)[ref.id] ?? mockToast,
  useRouteRef: () => (p: { name: string }) => `/catalog/default/resource/${p.name}`,
}));
jest.mock('./api', () => ({ ...jest.requireActual('./api'), useEveresto: () => mockCall }));
jest.mock('./data', () => ({ ...jest.requireActual('./data'), useSpaceRole: () => mockRole }));

const entity = (name: string, ann: Record<string, string> = {}) => ({ apiVersion: 'backstage.io/v1alpha1', kind: 'Resource', metadata: { name, annotations: ann }, spec: { system: 'orchid', type: 'gitops' } }) as any;

beforeEach(() => {
  jest.clearAllMocks();
  mockRole = { member: true, developer: true, maintainer: true, manager: true, owner: false };
  mockBackend = {};
});

describe('api: one way to call the backend', () => {
  const { useEveresto: realUse } = jest.requireActual('./api');
  it('turns HTTP failures into sentences a person can act on', () => {
    expect(friendlyError(403, 'only maintainers of orchid')).toBe('only maintainers of orchid');
    for (const s of [0, 401, 403, 404, 429, 503, 504, 418]) expect(friendlyError(s)).toMatch(/\w/);
    expect(friendlyError(502, 'Infisical down')).toMatch(/\(Infisical down\)/);
    expect(new EverestoError(409, 'x').status).toBe(409);
  });
  it('calls /api/everesto with JSON; network errors and error answers become EverestoError', async () => {
    const { result } = renderHook(() => realUse());
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ a: 1 }) });
    expect(await result.current('POST', '/x', { b: 2 })).toEqual({ a: 1 });
    expect(mockFetch).toHaveBeenCalledWith('https://bs.test/api/everesto/x', expect.objectContaining({ method: 'POST', body: '{"b":2}' }));
    mockFetch.mockRejectedValueOnce(new Error('offline'));
    await expect(result.current('GET', '/x')).rejects.toMatchObject({ status: 0 });
    mockFetch.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'namespace used' }) });
    await expect(result.current('GET', '/x')).rejects.toThrow('namespace used');
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => { throw new Error('not json'); } });
    await expect(result.current('GET', '/x')).rejects.toMatchObject({ status: 500 });
    expect(useEveresto).toBeDefined();
  });
});

describe('status chain', () => {
  const steps = [
    { id: 'git', title: 'Deployment in git', state: 'ok', detail: 'app-gitops/apps/dev' },
    { id: 'access', title: 'Cluster access to secrets', state: 'fail', detail: 'no login', fix: { text: 'Renew it', action: 'renew-access' } },
    { id: 'sync', title: 'Synced', state: 'wait', detail: 'waiting', etaSec: 90, fix: { text: 'Sync', action: 'argocd-sync', url: 'https://argocd/x' } },
    { id: 'secrets', title: 'App secrets', state: 'fail', detail: 'bad', fix: { text: 'Check names', action: 'secrets' } },
    { id: 'run', title: 'Running', state: 'off', detail: 'later' },
  ];
  it('summarizes an environment in one line', () => {
    expect(summarize(undefined)).toBeUndefined();
    expect(summarize({ env: 'dev', namespace: 'n', steps: [{ id: 'a', title: 'A', state: 'off', detail: '' }] } as any)).toBeUndefined();
    expect(summarize({ env: 'dev', namespace: 'n', steps: [{ id: 'url', title: 'u', state: 'ok', detail: '' }] } as any)?.text).toBe('Running · reachable');
    expect(summarize({ env: 'dev', namespace: 'n', steps: [{ id: 'a', title: 'Synced', state: 'wait', detail: '', etaSec: 30, fix: { text: '', action: 'argocd-sync' } }] } as any)?.text).toBe('Synced · 30 s — click Sync in ArgoCD');
    render(<StatusLine env={{ env: 'dev', namespace: 'n', steps: steps as any }} />);
    expect(screen.getByText(/Needs you: Cluster access to secrets — Renew it/)).toBeInTheDocument();
  });
  it('shows each step with its fix; a maintainer can renew cluster access', async () => {
    mockBackend = { 'GET /apps/app/status': { envs: [{ env: 'dev', namespace: 'dev-app', steps }, { env: 'prod', namespace: 'prod-app', steps: [{ id: 'git', title: 'g', state: 'off', detail: '' }] }] }, 'POST /apps/app/deployment/eso-login': {} };
    render(<StatusChain entity={entity('app-gitops')} />);
    await waitFor(() => expect(screen.getByText('dev · dev-app')).toBeInTheDocument());
    expect(screen.queryByText('prod · prod-app')).not.toBeInTheDocument(); // no prod yet
    expect(screen.getByRole('link', { name: 'Open in ArgoCD' })).toHaveAttribute('href', 'https://argocd/x');
    expect(screen.getByRole('link', { name: 'Open Secrets' })).toHaveAttribute('href', '/catalog/default/resource/app-gitops/secrets');
    expect(screen.getByText(/left/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Renew cluster access' }));
    await waitFor(() => expect(mockToast.post).toHaveBeenCalledWith(expect.objectContaining({ status: 'success' })));
    mockBackend['POST /apps/app/deployment/eso-login'] = new Error('denied');
    fireEvent.click(screen.getByRole('button', { name: 'Renew cluster access' }));
    await waitFor(() => expect(mockToast.post).toHaveBeenCalledWith(expect.objectContaining({ title: 'Renew cluster access failed: denied' })));
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
  });
  it('developers are told to ask a maintainer; errors are shown', async () => {
    mockRole = { ...mockRole, maintainer: false };
    mockBackend = { 'GET /apps/app/status': { envs: [{ env: 'dev', namespace: 'dev-app', steps }] } };
    render(<StatusChain entity={entity('app-gitops')} />);
    await waitFor(() => expect(screen.getByText('Ask a maintainer of orchid.')).toBeInTheDocument());
    mockBackend = { 'GET /apps/x/status': new Error('cluster down') };
    render(<StatusChain entity={entity('x-gitops')} />);
    await waitFor(() => expect(screen.getByText('Status not available: cluster down')).toBeInTheDocument());
  });
});

describe('Config panel', () => {
  it('edits plain env vars: add, rename (upper-cased), remove, validate, save, reset', async () => {
    const saved = jest.fn(() => ({ changed: true, argocdApp: 'dev-app' }));
    mockBackend = { 'GET /apps/app/config?env=dev': { env: 'dev', vars: [{ name: 'MODE', value: 'a' }], editable: true, canEdit: true }, 'POST /apps/app/config': saved };
    render(<ConfigPanel repo="app" env="dev" />);
    await waitFor(() => expect(screen.getByDisplayValue('MODE')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const names = screen.getAllByPlaceholderText('NAME');
    fireEvent.change(names[1], { target: { value: 'new-var' } });
    expect(screen.getByDisplayValue('NEW_VAR')).toBeInTheDocument();
    fireEvent.change(screen.getAllByPlaceholderText('value')[1], { target: { value: 'x' } });
    fireEvent.change(names[0], { target: { value: 'NEW_VAR' } });
    expect(screen.getByText(/each once/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove NEW_VAR' })[0]);
    fireEvent.click(screen.getByRole('button', { name: /Save dev config/ }));
    await waitFor(() => expect(saved).toHaveBeenCalledWith({ env: 'dev', vars: [{ name: 'NEW_VAR', value: 'x' }] }));
    await waitFor(() => expect(screen.getByText(/Committed — now Sync dev-app/)).toBeInTheDocument());
  });
  it('prod warning, reset, save errors, read-only reasons', async () => {
    mockBackend = { 'GET /apps/app/config?env=prod': { env: 'prod', vars: [], editable: true, canEdit: true }, 'POST /apps/app/config': new Error('only managers') };
    render(<ConfigPanel repo="app" env="prod" />);
    await waitFor(() => expect(screen.getByText('No config in prod.')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    fireEvent.change(screen.getByPlaceholderText('NAME'), { target: { value: 'A' } });
    expect(screen.getByText('This changes PROD.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Save prod config/ }));
    await waitFor(() => expect(mockToast.post).toHaveBeenCalledWith({ title: 'only managers', status: 'danger' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    mockBackend = { 'GET /apps/b/config?env=prod': { env: 'prod', vars: [{ name: 'P', value: '1' }], editable: false, canEdit: false, reason: 'platform deployment (Helm chart)' } };
    render(<ConfigPanel repo="b" env="prod" />);
    await waitFor(() => expect(screen.getByText('platform deployment (Helm chart)')).toBeInTheDocument());
    mockBackend = { 'GET /apps/c/config?env=dev': { env: 'dev', vars: [], editable: true, canEdit: false } };
    render(<ConfigPanel repo="c" env="dev" />);
    await waitFor(() => expect(screen.getByText(/needs developer, maintainer or manager rights/)).toBeInTheDocument());
    mockBackend = { 'GET /apps/d/config?env=dev': new Error('boom') };
    render(<ConfigPanel repo="d" env="dev" />);
    await waitFor(() => expect(screen.getByText('boom')).toBeInTheDocument());
  });
});

describe('Monitoring (Grafana)', () => {
  const dash = (path: string, imported = true) => ({ path, uid: path, title: `T ${path}`, imported, url: `https://g/d/${path}?orgId=7` });
  it('embeds the dashboards, picks one, deletes after a confirm', async () => {
    const del = jest.fn(() => ({ deleted: true }));
    mockBackend = { 'GET /apps/app/grafana': { inGit: true, orgId: 7, dashboards: [dash('grafana/dashboard.json'), dash('grafana/x.json', false)] }, 'POST /apps/app/grafana/delete': del };
    render(<GrafanaTab entity={entity('app-gitops')} />);
    await waitFor(() => expect(screen.getByTitle('Grafana — T grafana/dashboard.json')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('tab', { name: 'T grafana/x.json' }));
    expect(screen.getByText('Dashboard is in git, not in Grafana yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(del).toHaveBeenCalledWith({ path: 'grafana/x.json' }));
  });
  it('no dashboard yet: maintainers add the standard one; others are told who can', async () => {
    const add = jest.fn(() => ({}));
    mockBackend = { 'GET /apps/app/grafana': { inGit: false, orgId: null, dashboards: [] }, 'POST /apps/app/grafana': add };
    render(<GrafanaTab entity={entity('app-gitops')} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add dashboard' }));
    await waitFor(() => expect(add).toHaveBeenCalled());
    mockRole = { ...mockRole, maintainer: false };
    const view = render(<GrafanaTab entity={entity('app-gitops')} />);
    await waitFor(() => expect(within(view.container).getByText(/Only maintainers and managers of orchid can add dashboards/)).toBeInTheDocument());
    mockBackend = { 'GET /apps/z/grafana': new Error('grafana down') };
    render(<GrafanaTab entity={entity('z-gitops')} />);
    await waitFor(() => expect(screen.getByText('grafana down')).toBeInTheDocument());
  });
  it('the manage list (Edit deployment)', async () => {
    mockBackend = { 'GET /apps/app/grafana': { inGit: true, orgId: 7, dashboards: [dash('grafana/x.json')] }, 'POST /apps/app/grafana': new Error('exists') };
    render(<GrafanaManage repo="app" project="orchid" />);
    await waitFor(() => expect(screen.getByText('T grafana/x.json')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '+ Add dashboard (standard health)' }));
    await waitFor(() => expect(screen.getByText('exists')).toBeInTheDocument());
    mockRole = { ...mockRole, maintainer: false };
    mockBackend = { 'GET /apps/e/grafana': { inGit: false, dashboards: [] } };
    render(<GrafanaManage repo="e" project="orchid" />);
    await waitFor(() => expect(screen.getByText(/is empty/)).toBeInTheDocument());
  });
});

describe('Secrets tab', () => {
  const list = (over: Record<string, unknown> = {}) => ({ env: 'dev', canEdit: true, applyCmd: 'kubectl …', infisicalUrl: 'https://inf/p', secrets: [{ name: 'DB', updatedAt: new Date().toISOString(), placeholder: true }], ...over });
  it('lists names, adds / changes / deletes values (never shown), switches env', async () => {
    const set = jest.fn(() => ({ applyCmd: 'kubectl apply-now' }));
    const del = jest.fn(() => ({ applyCmd: 'kubectl after-delete' }));
    mockBackend = { 'GET /apps/app/secrets?env=dev': list(), 'GET /apps/app/secrets?env=prod': list({ env: 'prod', canEdit: false, secrets: [] }), 'GET /apps/app/config': { vars: [], editable: true, canEdit: true }, 'GET /apps/app/deployment/setup': { commands: [{ n: 1, title: 'once', cmd: 'x', env: 'once', creates: ['ns'], explain: 'e' }] }, 'POST /apps/app/secrets/delete': del, 'POST /apps/app/secrets': set, 'POST /apps/app/deployment/eso-login': { cmd: 'rotated' } };
    render(<SecretsTab entity={entity('app-gitops', { 'everesto.live/namespace': 'app' })} />);
    await waitFor(() => expect(screen.getByText('CHANGE_ME — not set yet')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Add secret' }));
    const dialog = screen.getByRole('dialog');
    const valueOf = (d: HTMLElement) => d.querySelector('input[type=password]')!;
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'api key' } });
    fireEvent.change(valueOf(dialog), { target: { value: 's3cret' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ env: 'dev', name: 'API_KEY', value: 's3cret' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Change value' })); // the list reloads after a save
    fireEvent.change(valueOf(screen.getByRole('dialog')), { target: { value: 'v2' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(set).toHaveBeenLastCalledWith({ env: 'dev', name: 'DB', value: 'v2' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(del).toHaveBeenCalledWith({ env: 'dev', name: 'DB' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Renew cluster access' }));
    await waitFor(() => expect(screen.getByText('rotated')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /prod · prod-app/ }));
    await waitFor(() => expect(screen.getByText(/changing prod secrets needs manager rights/)).toBeInTheDocument());
  });
  it('Backstage itself: prod only, names only, no setup / renew', async () => {
    mockBackend = { 'GET /apps/backstage-app/secrets?env=prod': list({ env: 'prod', canEdit: false, externalSecret: 'backstage-secrets', secrets: [{ name: 'POSTGRES_HOST', updatedAt: new Date().toISOString(), placeholder: false }] }), 'GET /apps/backstage-app/config': { vars: [], editable: false, canEdit: false } };
    render(<SecretsTab entity={entity('backstage-app-gitops', { 'everesto.live/protected': 'true', 'everesto.live/envs': 'prod', 'everesto.live/namespace': 'backstage' })} />);
    await waitFor(() => expect(screen.getByText('POSTGRES_HOST')).toBeInTheDocument());
    expect(screen.getByText(/platform deployment — read-only here/)).toBeInTheDocument();
    expect(screen.getByText(/Kubernetes Secret backstage-secrets/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /dev ·/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Cluster access to secrets')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add secret' })).not.toBeInTheDocument();
    await act(async () => undefined);
  });
});
