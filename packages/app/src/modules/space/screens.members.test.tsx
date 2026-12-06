/**
 * Members page + access sync card, with the REAL role hooks (data.ts) over a fake catalog and identity:
 * who sees which buttons, invite / remove a role, and the platform-team access sync (preview, apply).
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ProjectMembers } from './ProjectMembers';

const mockToast = { post: jest.fn() };
let mockRefs: string[] = [];
const user = (name: string, profile: Record<string, unknown> = {}) => ({ apiVersion: 'backstage.io/v1alpha1', kind: 'User', metadata: { name }, spec: { profile } });
const group = (name: string, members: string[]) => ({ kind: 'Group', metadata: { name }, relations: members.map(m => ({ type: 'hasMember', targetRef: `user:default/${m}` })) });
const mockCatalog = {
  getEntities: jest.fn(async () => ({ items: [group('orchid-managers', ['boss']), group('orchid-developers', ['dev1', 'boss']), group('orchid-viewers', [])] })),
  getEntitiesByRefs: jest.fn(async ({ entityRefs }: { entityRefs: string[] }) => ({ items: entityRefs.map(r => {
    const n = r.split('/')[1];
    return n === 'boss' ? user(n, { displayName: 'The Boss', email: 'b@x.io', picture: 'p.png' }) : user(n, { displayName: 42 });
  }) })),
  getEntityByRef: jest.fn(async () => ({ spec: { domain: 'blackbuck' } })),
};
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
    'core.identity': { getBackstageIdentity: async () => ({ ownershipEntityRefs: mockRefs }) },
    'plugin.catalog.service': mockCatalog,
  } as Record<string, unknown>)[ref.id] ?? mockToast,
}));
jest.mock('@backstage/plugin-catalog-react', () => ({
  ...jest.requireActual('@backstage/plugin-catalog-react'),
  useEntity: () => ({ entity: { kind: 'System', metadata: { name: 'orchid' }, spec: { domain: 'blackbuck' } } }),
  EntityRefLink: ({ children }: { children: unknown }) => <a href="#user">{children as any}</a>,
}));
jest.mock('@backstage/core-components', () => ({ Progress: () => <div>loading…</div>, ResponseErrorPanel: ({ error }: { error: Error }) => <div>error: {error.message}</div> }));
jest.mock('./api', () => ({ ...jest.requireActual('./api'), useEveresto: () => mockCall }));

beforeEach(() => {
  jest.clearAllMocks();
  mockBackend = {};
  mockRefs = ['user:default/jacer7', 'group:default/platform-team'];
});

describe('Members page', () => {
  it('one row per person with all their roles; the owner may invite (several roles) and remove any role', async () => {
    const invite = jest.fn(() => ({ done: ['user newbie created', 'access: would add newbie to team orchid-developers'], warn: ['already viewers'] }));
    mockBackend = { 'POST /spaces/orchid/members/remove': { done: ['boss removed from orchid-managers'], warn: [] }, 'POST /spaces/orchid/members': invite, 'GET /access/status': { lastRun: null, everyMinutes: 30 } };
    render(<ProjectMembers />);
    await waitFor(() => expect(screen.getByText('The Boss')).toBeInTheDocument());
    expect(screen.getByText('@boss · b@x.io')).toBeInTheDocument();
    expect(screen.getByText('@dev1 · no email')).toBeInTheDocument();
    expect(screen.getAllByText('Manager').length).toBeGreaterThan(1);

    fireEvent.click(screen.getByRole('button', { name: 'Invite member' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getAllByRole('textbox')[0], { target: { value: 'newbie' } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Maintainer/ }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Developer/ })); // off again
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Developer/ }));
    fireEvent.change(within(dialog).getAllByRole('textbox')[1], { target: { value: 'n@x.io' } });
    fireEvent.change(within(dialog).getAllByRole('textbox')[2], { target: { value: 'New Bie' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Add/ }));
    await waitFor(() => expect(invite).toHaveBeenCalledWith({ username: 'newbie', roles: ['maintainers', 'developers'], email: 'n@x.io', displayName: 'New Bie' }));
    await waitFor(() => expect(screen.getByText('Access applied (GitHub, ArgoCD, SonarQube)')).toBeInTheDocument());
    expect(screen.getByText('add newbie to team orchid-developers')).toBeInTheDocument();
    expect(screen.getByText(/⚠ already viewers/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    const chips = await screen.findAllByRole('button', { name: 'Manager' });
    fireEvent.click(chips[0].querySelector('svg')!); // the chip's × = remove that role
    const confirm = screen.getByRole('dialog');
    fireEvent.click(within(confirm).getByRole('button', { name: /^Remove/ }));
    await waitFor(() => expect(mockCall).toHaveBeenCalledWith('POST', '/spaces/orchid/members/remove', { username: 'boss', role: 'managers' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }));
  });
  it('a developer sees the list, no invite button; errors are toasts', async () => {
    mockRefs = ['user:default/dev1', 'group:default/orchid-developers'];
    render(<ProjectMembers />);
    await waitFor(() => expect(screen.getByText('The Boss')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Invite member' })).not.toBeInTheDocument();
  });
  it('a maintainer may only give developer / viewer; a failing invite is a toast', async () => {
    mockRefs = ['user:default/m', 'group:default/orchid-maintainers'];
    mockBackend = { 'POST /spaces/orchid/members': new Error('only the owner can give managers') };
    render(<ProjectMembers />);
    fireEvent.click(await screen.findByRole('button', { name: 'Invite member' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByRole('checkbox', { name: /Manager/ })).not.toBeInTheDocument();
    fireEvent.change(within(dialog).getAllByRole('textbox')[0], { target: { value: 'x' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Add/ }));
    await waitFor(() => expect(mockToast.post).toHaveBeenCalledWith({ title: 'only the owner can give managers', status: 'danger' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  });
  it('catalog errors are shown', async () => {
    mockCatalog.getEntities.mockRejectedValueOnce(new Error('catalog down'));
    render(<ProjectMembers />);
    await waitFor(() => expect(screen.getByText('error: catalog down')).toBeInTheDocument());
  });
});

describe('Access sync card (platform-team)', () => {
  it('shows the last run, previews by system, applies the differences', async () => {
    mockBackend = {
      'GET /access/status': { everyMinutes: 30, lastRun: { at: new Date().toISOString(), trigger: 'automatic', dryRun: false, actions: ['x'], warnings: ['w'] } },
      'POST /access/sync?dryRun=1': { dryRun: true, actions: ['would add a to team orchid-developers', 'SonarQube: add a to orchid-developers', 'would update ArgoCD roles (…)', 'Grafana: orchid: add a as Viewer'], warnings: ['Grafana: b — after first login'] },
      'POST /access/sync?dryRun=0': { dryRun: false, actions: ['add a'], warnings: [] },
    };
    render(<ProjectMembers />);
    await waitFor(() => expect(screen.getByText(/1 change\(s\) applied/)).toBeInTheDocument()); // the card loads the role first, then its status
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(screen.getByText('Preview — 4 difference(s), 1 warning(s) — nothing changed yet')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Grafana'));
    expect(screen.getByText('orchid: add a as Viewer')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Apply 4 differences' }));
    await waitFor(() => expect(mockToast.post).toHaveBeenCalledWith(expect.objectContaining({ title: 'Synced — 1 change(s) applied' })));
    await waitFor(() => expect(screen.getByText('Synced — 1 change(s) applied, 0 warning(s)')).toBeInTheDocument());
  });
  it('nothing to do / never ran / failures', async () => {
    mockBackend = { 'GET /access/status': { everyMinutes: null, lastRun: null }, 'POST /access/sync?dryRun=1': { dryRun: true, actions: [], warnings: [] }, 'POST /access/sync?dryRun=0': new Error('GitHub down') };
    render(<ProjectMembers />);
    await waitFor(() => expect(screen.getByText('No sync since Backstage started.')).toBeInTheDocument()); // see above: it re-renders while loading
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    await waitFor(() => expect(screen.getByText('✓ Everything matches Backstage')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    await waitFor(() => expect(mockToast.post).toHaveBeenCalledWith({ title: 'Sync failed: GitHub down', status: 'danger' }));
  });
});
