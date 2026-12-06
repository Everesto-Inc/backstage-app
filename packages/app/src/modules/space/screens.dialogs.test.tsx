/** Import repository + Create space dialogs against a fake /api/everesto. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ImportRepoDialog } from './ImportRepoDialog';
import { CreateSpaceDialog } from './CreateSpaceDialog';

const mockToast = { post: jest.fn() };
let mockBackend: Record<string, unknown> = {};
const mockCall = jest.fn(async (method: string, path: string, body?: unknown) => {
  const key = Object.keys(mockBackend).find(k => `${method} ${path}`.startsWith(k));
  const v = key ? mockBackend[key] : undefined;
  if (v instanceof Error) throw v;
  return typeof v === 'function' ? (v as (b: unknown) => unknown)(body) : v;
});
jest.mock('@backstage/core-plugin-api', () => ({ ...jest.requireActual('@backstage/core-plugin-api'), useApi: () => mockToast }));
jest.mock('./api', () => ({ ...jest.requireActual('./api'), useEveresto: () => mockCall }));

beforeEach(() => { jest.clearAllMocks(); mockBackend = {}; });

/** MUI selects of the dialog, in order (0 = Repository, 1 = Stack) — they carry no accessible name */
const selects = () => [...document.querySelectorAll('[aria-haspopup="listbox"]')] as HTMLElement[];
const choose = (index: number, option: RegExp) => {
  fireEvent.mouseDown(selects()[index]);
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: option }));
};

describe('Import repository', () => {
  it('pick a repo (stack from its language), switches, Trivy report, import → the PR + what was done', async () => {
    const imported = jest.fn(() => ({ prUrl: 'https://github.com/pr/9', done: ['branch', 'access: team orchid-developers: push'], warn: ['secret scanning off'] }));
    mockBackend = { 'GET /spaces/orchid/importable': { repos: [{ name: 'old-java', language: 'Java', private: true, description: 'a legacy service' }, { name: 'web', language: 'TypeScript', private: false, description: '' }, { name: 'my_portfolio', language: 'TypeScript', private: false, description: '', problem: 'rename it on GitHub' }] }, 'POST /spaces/orchid/import': imported };
    const onClose = jest.fn();
    render(<ImportRepoDialog project="orchid" open onClose={onClose} />);
    await screen.findByText('Repositories that are in no space yet');
    choose(0, /old-java · Java · private — a legacy service/);
    expect(selects()[1]).toHaveTextContent('Java (Maven)');
    fireEvent.mouseDown(selects()[0]);
    expect(within(screen.getByRole('listbox')).getByRole('option', { name: /my_portfolio/ })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('Not yet: rename it on GitHub')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
    choose(0, /^web/);
    expect(selects()[1]).toHaveTextContent('Docker only');
    choose(1, /Python/);
    for (const box of [/Tests \+ coverage/, /Lint/, /SonarQube/, /Semgrep/, /Dependabot/]) fireEvent.click(screen.getByRole('checkbox', { name: box }));
    fireEvent.click(screen.getByRole('radio', { name: 'Report only' }));
    expect(screen.getByText(/findings are shown but never block/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    await waitFor(() => expect(imported).toHaveBeenCalledWith({ repo: 'web', stack: 'python', tests: false, lint: true, semgrep: true, sonarqube: false, dependabot: false, trivy: 'report' }));
    await waitFor(() => expect(screen.getByRole('link', { name: 'Open the pull request →' })).toHaveAttribute('href', 'https://github.com/pr/9'));
    expect(screen.getByText('team orchid-developers: push')).toBeInTheDocument();
    expect(screen.getByText('⚠ secret scanning off')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });
  it('nothing to import, load errors, failing import', async () => {
    mockBackend = { 'GET /spaces/orchid/importable': { repos: [] } };
    render(<ImportRepoDialog project="orchid" open onClose={jest.fn()} />);
    await waitFor(() => expect(screen.getByText(/every repo is already in a space/)).toBeInTheDocument());
    mockBackend = { 'GET /spaces/lotus/importable': new Error('only maintainers') };
    render(<ImportRepoDialog project="lotus" open onClose={jest.fn()} />);
    await waitFor(() => expect(screen.getByText('only maintainers')).toBeInTheDocument());
  });
  it('a failing import is a toast', async () => {
    mockBackend = { 'GET /spaces/orchid/importable': { repos: [{ name: 'a', language: 'Python' }] }, 'POST /spaces/orchid/import': new Error('default branch is master') };
    render(<ImportRepoDialog project="orchid" open onClose={jest.fn()} />);
    await screen.findByText('Repositories that are in no space yet');
    choose(0, /^a/);
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    await waitFor(() => expect(mockToast.post).toHaveBeenCalledWith({ title: 'Import failed: default branch is master', status: 'danger' }));
  });
});

describe('Create space', () => {
  const free = Array.from({ length: 14 }, (_, i) => `flower${String.fromCharCode(97 + i)}`);
  it('suggestions (more…), own name, format check, create', async () => {
    const created = jest.fn(() => ({ done: ['space lotus created'] }));
    const onCreated = jest.fn();
    mockBackend = { 'GET /entities/blackbuck/spaces/suggest': { canCreate: true, free }, 'POST /entities/blackbuck/spaces': created };
    render(<CreateSpaceDialog entity="blackbuck" entityTitle="Blackbuck" open onClose={jest.fn()} onCreated={onCreated} />);
    fireEvent.click(await screen.findByRole('button', { name: 'flowera' }));
    expect(screen.getByText('Shown as “DevOps Space – Flowera”')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'more…' }));
    const input = screen.getAllByRole('textbox')[0];
    fireEvent.change(input, { target: { value: '9Bad' } });
    expect(screen.getByText(/2–24 characters/)).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'my-lotus' } });
    expect(screen.getByText(/Not in the suggestions/)).toBeInTheDocument();
    fireEvent.change(screen.getAllByRole('textbox')[1], { target: { value: 'the lotus team' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create space' }));
    await waitFor(() => expect(created).toHaveBeenCalledWith({ name: 'my-lotus', description: 'the lotus team' }));
    await waitFor(() => expect(screen.getByText('space lotus created')).toBeInTheDocument());
    expect(onCreated).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  });
  it('only owners / entity managers; errors', async () => {
    mockBackend = { 'GET /entities/okapi/spaces/suggest': { canCreate: false, free: [] } };
    const a = render(<CreateSpaceDialog entity="okapi" entityTitle="Okapi" open onClose={jest.fn()} onCreated={jest.fn()} />);
    await waitFor(() => expect(screen.getByText(/Only the owner or a manager of Okapi/)).toBeInTheDocument());
    a.unmount();
    mockBackend = { 'GET /entities/x/spaces/suggest': new Error('catalog down') };
    const b = render(<CreateSpaceDialog entity="x" entityTitle="X" open onClose={jest.fn()} onCreated={jest.fn()} />);
    await waitFor(() => expect(screen.getByText('catalog down')).toBeInTheDocument());
    b.unmount();
    mockBackend = { 'GET /entities/y/spaces/suggest': { canCreate: true, free: ['iris'] }, 'POST /entities/y/spaces': new Error('taken') };
    render(<CreateSpaceDialog entity="y" entityTitle="Y" open onClose={jest.fn()} onCreated={jest.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'iris' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create space' }));
    await waitFor(() => expect(mockToast.post).toHaveBeenCalledWith({ title: 'Create space failed: taken', status: 'danger' }));
  });
});
