import { useState } from 'react';
import { Entity } from '@backstage/catalog-model';
import { Box, Button, Link, Typography, useTheme } from '@material-ui/core';
import OpenInNew from '@material-ui/icons/OpenInNew';
import useAsyncRetry from 'react-use/esm/useAsyncRetry';
import { useEveresto } from './api';
import { insightsTarget } from './insights';

type Link_ = { inGit: boolean; files: string[]; orgId: number | null; uid: string; imported: boolean; url: string };

const Note = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <Box p={2} borderRadius={12} style={{ border: '1px dashed rgba(128,128,128,0.4)' }}>
    <Typography variant="subtitle2" gutterBottom>{title}</Typography>
    <Typography variant="body2" color="textSecondary" component="div">{children}</Typography>
  </Box>
);

/**
 * Deployment → Monitoring tab: the app's Grafana dashboard (org = its DevOps Space, data limited to the space's
 * namespaces), embedded. The dashboard is a file in <app>-gitops/grafana/ — edited in git, imported by the access sync.
 */
export const GrafanaTab = ({ entity }: { entity: Entity }) => {
  const api = useEveresto();
  const theme = useTheme();
  const { repo } = insightsTarget(entity);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string>();
  const { value: g, loading, error, retry } = useAsyncRetry(async () => (await api('GET', `/apps/${encodeURIComponent(repo)}/grafana`)) as Link_, [repo]);

  if (loading) return <Typography variant="body2" color="textSecondary">Loading…</Typography>;
  if (error || !g) return <Note title="Grafana unavailable">{error?.message ?? 'No answer from Backstage.'}</Note>;

  const add = async () => {
    setAdding(true); setAddError(undefined);
    try { await api('POST', `/apps/${encodeURIComponent(repo)}/grafana`); retry(); } catch (e: any) { setAddError(e?.message ?? String(e)); } finally { setAdding(false); }
  };
  const gitLink = <Link href={`https://github.com/Everesto-Inc/${repo}-gitops/tree/main/grafana`} target="_blank" rel="noopener">{repo}-gitops/grafana/</Link>;

  if (!g.inGit) {
    return (
      <Note title="No Grafana dashboard yet">
        This deployment has no <code>grafana/dashboard.json</code>. <b>Add dashboard</b> commits the default one
        (replicas, restarts, OOM kills, memory against the quota, CPU, network — dev and prod) to {repo}-gitops; it then
        appears in Grafana under your DevOps Space. Maintainers and managers only.
        <Box mt={1.5}><Button variant="contained" color="primary" size="small" disabled={adding} onClick={add}>{adding ? 'Adding…' : 'Add dashboard'}</Button></Box>
        {addError && <Box mt={1} color="error.main">{addError}</Box>}
      </Note>
    );
  }
  if (!g.orgId || !g.imported) {
    return (
      <Note title="Dashboard is in git, not in Grafana yet">
        {gitLink} is imported into Grafana by the access sync (every 30 min, or <b>Sync now</b> on the space's Members tab).
        <Box mt={1}><Button size="small" onClick={retry}>Check again</Button></Box>
      </Note>
    );
  }
  const src = `${g.url}&kiosk&theme=${theme.palette.type === 'dark' ? 'dark' : 'light'}`;
  return (
    <Box>
      <Box display="flex" alignItems="center" mb={1} style={{ gap: 16 }}>
        <Link href={g.url} target="_blank" rel="noopener" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          Open in Grafana <OpenInNew style={{ fontSize: 14 }} />
        </Link>
        <Typography variant="caption" color="textSecondary">
          Source: {gitLink} — change it there; edits made in Grafana are overwritten by the next sync.
          Not loading? Sign in to Grafana once (Sign in with GitHub).
        </Typography>
      </Box>
      <iframe title={`Grafana — ${repo}`} src={src} style={{ width: '100%', height: 900, border: 0, borderRadius: 12 }} />
    </Box>
  );
};
