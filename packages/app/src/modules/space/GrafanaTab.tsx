import { ReactNode, useState } from 'react';
import { Entity } from '@backstage/catalog-model';
import { Box, Button, Link, Tab, Tabs, Typography, useTheme } from '@material-ui/core';
import OpenInNew from '@material-ui/icons/OpenInNew';
import useAsyncRetry from 'react-use/esm/useAsyncRetry';
import { useEveresto } from './api';
import { insightsTarget } from './insights';
import { useSpaceRole } from './data';
import { STATUS } from '../tools/charts';
import { specText } from '../specText';

type Dash = { path: string; uid: string; title: string; imported: boolean; url: string };
type Link_ = { inGit: boolean; orgId: number | null; dashboards: Dash[] };

const STANDARD = 'grafana/dashboard.json';

const Note = ({ title, children }: { title: string; children: ReactNode }) => (
  <Box p={2} borderRadius={12} style={{ border: '1px dashed rgba(128,128,128,0.4)' }}>
    <Typography variant="subtitle2" gutterBottom>{title}</Typography>
    <Typography variant="body2" color="textSecondary" component="div">{children}</Typography>
  </Box>
);

const gitLink = (repo: string) => (
  <Link href={`https://github.com/Everesto-Inc/${repo}-gitops/tree/main/grafana`} target="_blank" rel="noopener">{repo}-gitops/grafana/</Link>
);

/** The app's dashboards (GET), add the standard one, delete one — add/delete: maintainers, managers, platform-team. */
const useDashboards = (repo: string) => {
  const api = useEveresto();
  const state = useAsyncRetry(async () => (await api('GET', `/apps/${encodeURIComponent(repo)}/grafana`)) as Link_, [repo]);
  const [busy, setBusy] = useState<string>(); // 'add' | path being deleted
  const [error, setError] = useState<string>();
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setError(undefined);
    try { await fn(); state.retry(); } catch (e: any) { setError(e?.message ?? String(e)); } finally { setBusy(undefined); }
  };
  return {
    ...state,
    busy,
    error: error ?? state.error?.message, // an add/delete error, else the load error (was hidden before)
    add: () => act('add', () => api('POST', `/apps/${encodeURIComponent(repo)}/grafana`)),
    remove: (path: string) => act(path, () => api('POST', `/apps/${encodeURIComponent(repo)}/grafana/delete`, { path })),
  };
};

/** A delete button that asks once more ("Confirm delete") before it acts. */
const DeleteButton = ({ busy, onConfirm }: { busy: boolean; onConfirm: () => void }) => {
  const [armed, setArmed] = useState(false);
  if (busy) return <Button size="small" disabled>Deleting…</Button>;
  return armed ? (
    <Box display="inline-flex" style={{ gap: 4 }}>
      <Button size="small" variant="contained" disableElevation style={{ background: STATUS.critical, color: '#fff' }} onClick={() => { setArmed(false); onConfirm(); }}>
        Confirm delete
      </Button>
      <Button size="small" onClick={() => setArmed(false)}>Cancel</Button>
    </Box>
  ) : (
    <Button size="small" style={{ color: STATUS.critical }} onClick={() => setArmed(true)}>Delete</Button>
  );
};

/**
 * Grafana dashboards of a deployment as a list: open, delete (removes the file in git AND the dashboard in Grafana),
 * add the standard health dashboard. Used in Edit deployment; the Monitoring tab embeds them.
 */
export const GrafanaManage = ({ repo, project }: { repo: string; project: string }) => {
  const canManage = useSpaceRole(project).maintainer; // maintainers, managers (+ entity admins), platform-team
  const d = useDashboards(repo);
  if (d.loading) return <Typography variant="body2" color="textSecondary">Loading dashboards…</Typography>;
  if (d.error && !d.value) return <Typography variant="body2" color="error">{d.error}</Typography>;
  const list = d.value?.dashboards ?? [];
  const hasStandard = list.some(x => x.path === STANDARD);
  return (
    <Box>
      {list.length === 0 && <Typography variant="body2" color="textSecondary">No dashboard yet — {gitLink(repo)} is empty.</Typography>}
      {list.map(x => (
        <Box key={x.path} display="flex" alignItems="center" style={{ gap: 12, padding: '4px 0' }}>
          <span style={{ flex: 1, minWidth: 0 }}>
            <b>{x.title}</b>{' '}
            <Typography component="span" variant="caption" color="textSecondary">{x.path}{x.imported ? '' : ' · not in Grafana yet (next sync)'}</Typography>
          </span>
          {x.imported && <Link href={x.url} target="_blank" rel="noopener" style={{ fontSize: 13 }}>Open</Link>}
          {canManage && <DeleteButton busy={d.busy === x.path} onConfirm={() => d.remove(x.path)} />}
        </Box>
      ))}
      {canManage && !hasStandard && (
        <Box mt={1}>
          <Button size="small" variant="outlined" disabled={!!d.busy} onClick={d.add}>
            {d.busy === 'add' ? 'Adding…' : '+ Add dashboard (standard health)'}
          </Button>
        </Box>
      )}
      {!canManage && <Typography variant="caption" color="textSecondary">Only maintainers and managers of {project} can add or delete dashboards.</Typography>}
      {d.error && <Box mt={1} color="error.main">{d.error}</Box>}
    </Box>
  );
};

/**
 * Deployment → Monitoring tab: the app's Grafana dashboards (org = its DevOps Space, data limited to the space's
 * namespaces), embedded. Each one is a file in <app>-gitops/grafana/ — edited in git, imported by the access sync.
 */
export const GrafanaTab = ({ entity }: { entity: Entity }) => {
  const theme = useTheme();
  const { repo } = insightsTarget(entity);
  const project = specText(entity.spec?.system);
  const canManage = useSpaceRole(project).maintainer;
  const g = useDashboards(repo);
  const [pick, setPick] = useState(0);

  if (g.loading) return <Typography variant="body2" color="textSecondary">Loading…</Typography>;
  if (!g.value) return <Note title="Grafana unavailable">{g.error ?? 'No answer from Backstage.'}</Note>;
  const list = g.value.dashboards;
  const hasStandard = list.some(x => x.path === STANDARD);
  const addLabel = list.length ? '+ Standard health dashboard' : 'Add dashboard';
  const addButton = canManage && !hasStandard && (
    <Button size="small" variant={list.length ? 'text' : 'contained'} color="primary" disabled={!!g.busy} onClick={g.add}
      title="grafana/dashboard.json: replicas, restarts, OOM kills, memory vs quota, CPU, network">
      {g.busy === 'add' ? 'Adding…' : addLabel}
    </Button>
  );

  if (!list.length) {
    return (
      <Note title="No Grafana dashboard yet">
        This deployment has no dashboard in {gitLink(repo)}. <b>Add dashboard</b> commits the standard one (replicas,
        restarts, OOM kills, memory against the quota, CPU, network — dev and prod) and imports it into Grafana under your
        DevOps Space.
        <Box mt={1.5}>{addButton || <i>Only maintainers and managers of {project} can add dashboards.</i>}</Box>
        {g.error && <Box mt={1} color="error.main">{g.error}</Box>}
      </Note>
    );
  }

  const i = Math.min(pick, list.length - 1);
  const d = list[i];
  const picker = list.length > 1 && (
    <Tabs value={i} onChange={(_, v) => setPick(v)} indicatorColor="primary" textColor="primary" variant="scrollable">
      {list.map(x => <Tab key={x.path} label={x.title} />)}
    </Tabs>
  );
  const toolbar = (
    <Box display="flex" alignItems="center" my={1} style={{ gap: 16, flexWrap: 'wrap' }}>
      {d.imported && (
        <Link href={d.url} target="_blank" rel="noopener" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          Open in Grafana <OpenInNew style={{ fontSize: 14 }} />
        </Link>
      )}
      {addButton}
      {canManage && <DeleteButton busy={g.busy === d.path} onConfirm={() => { setPick(0); g.remove(d.path); }} />}
      <Typography variant="caption" color="textSecondary">
        Source: <code>{d.path}</code> in {gitLink(repo)} — change it there; edits made in Grafana are overwritten by the next sync.
        {d.imported && ' Not loading? Sign in to Grafana once (Sign in with GitHub).'}
      </Typography>
    </Box>
  );
  return (
    <Box>
      {picker}
      {g.error && <Box mt={1} color="error.main">{g.error}</Box>}
      {toolbar}
      {d.imported ? (
        <iframe key={d.uid} title={`Grafana — ${d.title}`} src={`${d.url}&kiosk&theme=${theme.palette.type === 'dark' ? 'dark' : 'light'}`}
          style={{ width: '100%', height: 900, border: 0, borderRadius: 12 }} />
      ) : (
        <Note title="Dashboard is in git, not in Grafana yet">
          <code>{d.path}</code> is imported by the access sync (every 30 min, or <b>Sync now</b> on the space's Members tab).
          <Box mt={1}><Button size="small" onClick={g.retry}>Check again</Button></Box>
        </Note>
      )}
    </Box>
  );
};
