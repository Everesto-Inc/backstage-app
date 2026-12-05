import { useState } from 'react';
import { useEveresto } from './api';
import { BusyBar, BusyButton } from './Busy';
import { Entity } from '@backstage/catalog-model';
import { useApi } from '@backstage/core-plugin-api';
import { toastApiRef } from '@backstage/frontend-plugin-api';
import {
  Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Link, TextField, Typography,
} from '@material-ui/core';
import Lock from '@material-ui/icons/Lock';
import useAsyncRetry from 'react-use/esm/useAsyncRetry';
import useAsync from 'react-use/esm/useAsync';
import { STATUS } from '../tools/charts';
import { CmdBox } from './CreateDeploymentDialog';
import { SetupStep, SetupSteps } from './CdActions';
import { ago, envsOf, insightsTarget, isPlatformDeployment, nsOf } from './insights';
import { useSpaceRole } from './data';
import { ConfigPanel } from './ConfigPanel';
import { specText } from '../specText';

/**
 * Deployment → Secrets tab (real). Infisical project <app>-gitops, env dev / prod — plus the plain Config (ConfigPanel).
 * Names + last change only; values are write-only (never sent to the browser).
 * dev: developers / maintainers / owners · prod: maintainers / owners (enforced by the backend).
 */
type Env = 'dev' | 'prod';
type List = { env: Env; canEdit: boolean; externalSecret?: string; secrets: { name: string; updatedAt: string; placeholder: boolean }[]; applyCmd: string; infisicalUrl: string };
const VAR = /^[A-Z][A-Z0-9_]{0,63}$/;

export const SecretsTab = ({ entity }: { entity: Entity }) => {
  const toastApi = useApi(toastApiRef);
  const repo = insightsTarget(entity).repo;
  const project = specText(entity.spec?.system);
  const envs = envsOf(entity);
  const platform = isPlatformDeployment(entity); // Backstage itself: names only, changed in Infisical by platform-team
  const [env, setEnv] = useState<Env>(envs[0]);
  const [edit, setEdit] = useState<{ name: string; isNew: boolean } | undefined>();
  const [value, setValue] = useState('');
  const [newName, setNewName] = useState('');
  const [del, setDel] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [renewing, setRenewing] = useState(false);
  const [applyCmd, setApplyCmd] = useState<string | undefined>();
  const [esoCmd, setEsoCmd] = useState<string | undefined>();

  const isMaintainer = useSpaceRole(project).maintainer; // includes entity admins

  const api = useEveresto();
  const call = (method: 'GET' | 'POST', path: string, body?: unknown) => api(method, `/apps/${encodeURIComponent(repo)}${path}`, body);
  const list = useAsyncRetry(async (): Promise<List> => call('GET', `/secrets?env=${env}`), [env, repo]);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); list.retry(); } catch (e: any) { toastApi.post({ title: e.message, status: 'danger' }); } finally { setBusy(false); }
  };

  const save = () => run(async () => {
    const name = edit!.isNew ? newName : edit!.name;
    const r = await call('POST', '/secrets', { env, name, value });
    setApplyCmd(r.applyCmd);
    toastApi.post({ title: `${name} saved in ${env} — run the command below (or wait for the next deploy)`, status: 'success', timeout: 5000 });
    setEdit(undefined); setValue(''); setNewName('');
  });
  const remove = () => run(async () => {
    const r = await call('POST', '/secrets/delete', { env, name: del });
    setApplyCmd(r.applyCmd);
    setDel(undefined);
  });
  const newLogin = async () => {
    setRenewing(true);
    try { setEsoCmd((await call('POST', '/deployment/eso-login')).cmd); } catch (e: any) { toastApi.post({ title: e.message, status: 'danger' }); } finally { setRenewing(false); }
  };

  const { value: steps = [] } = useAsync(async (): Promise<SetupStep[]> => (platform ? [] : (await call('GET', '/deployment/setup')).commands), [repo, platform]);
  const d = list.value;
  const canEdit = !!d?.canEdit;
  const row = { display: 'flex', alignItems: 'center', gap: 12, padding: '8px 0', borderTop: '1px solid rgba(128,128,128,0.15)' } as const;

  return (
    <Box maxWidth={980}>
      <Box display="flex" alignItems="center" style={{ gap: 8 }} mb={2}>
        {envs.map(e => (
          <Button key={e} size="small" variant={env === e ? 'contained' : 'outlined'} color="primary" disableElevation
            onClick={() => { setEnv(e); setApplyCmd(undefined); }}>
            {e} · {nsOf(entity, e)}
          </Button>
        ))}
        <Typography variant="caption" color="textSecondary" style={{ marginLeft: 8 }}>
          {platform && 'platform deployment — read-only here: secrets are changed in Infisical by platform-team'}
          {!platform && (env === 'prod' ? 'prod: only managers can change secrets' : 'dev: developers, maintainers and managers can change secrets')}
        </Typography>
        {d?.infisicalUrl && <Box ml="auto"><Link href={d.infisicalUrl} target="_blank" rel="noopener">Open in Infisical</Link></Box>}
      </Box>

      <Box p={2} borderRadius={12} style={{ border: '1px solid rgba(128,128,128,0.25)' }}>
        <Box display="flex" alignItems="center">
          <Typography variant="subtitle2">Secrets — Infisical / {env} → Kubernetes Secret {d?.externalSecret ?? repo}</Typography>
          {canEdit && <Box ml="auto"><Button size="small" color="primary" variant="outlined" onClick={() => { setEdit({ name: '', isNew: true }); setNewName(''); setValue(''); }}>Add secret</Button></Box>}
        </Box>
        {list.loading && <Box mt={1}><BusyBar busy hint={`Loading ${env} secrets from Infisical…`} /></Box>}
        {list.error && <Typography variant="body2" style={{ color: STATUS.critical }}>{list.error.message}</Typography>}
        {d?.secrets.length === 0 && <Typography variant="body2" color="textSecondary">No secrets in {env} yet.</Typography>}
        {d?.secrets.map(s => (
          <div key={s.name} style={row}>
            <Lock style={{ fontSize: 16, opacity: 0.6 }} />
            <code style={{ flex: 1 }}>{s.name}</code>
            {s.placeholder && <span style={{ color: STATUS.warning, fontSize: 12, fontWeight: 600 }}>CHANGE_ME — not set yet</span>}
            <Typography variant="caption" color="textSecondary">changed {ago(s.updatedAt)}</Typography>
            {canEdit && (
              <>
                <Button size="small" variant="outlined" onClick={() => { setEdit({ name: s.name, isNew: false }); setValue(''); }}>Change value</Button>
                <Button size="small" style={{ color: STATUS.critical }} onClick={() => setDel(s.name)}>Delete</Button>
              </>
            )}
          </div>
        ))}
        {d && !canEdit && !platform && <Typography variant="caption" color="textSecondary">You can see the names; changing {env} secrets needs {env === 'prod' ? 'manager' : 'developer, maintainer or manager'} rights in {project}.</Typography>}
        <Typography variant="caption" color="textSecondary" component="div" style={{ marginTop: 8 }}>
          Values are never shown here — only written. The cluster picks up changes within 5 minutes; the app reads them when it (re)starts.
        </Typography>
      </Box>

      <ConfigPanel repo={repo} env={env} />

      <Box mt={2}>
        <CmdBox title={platform
          ? `After changing a secret in Infisical — load it now (refresh ${d?.externalSecret ?? 'the secret'} + restart the pod in ${nsOf(entity, env)}; ~2 min downtime). Otherwise the pod gets it within an hour, on its next restart.`
          : `After changing a secret — apply it now (refresh the secrets now + restart ${repo} in ${nsOf(entity, env)}). Only works once the app runs there: first setup = Edit deployment → Setup commands, then Sync.`} cmd={applyCmd ?? d?.applyCmd ?? ''} />
      </Box>

      {!platform && <Box mt={3} p={2} borderRadius={12} style={{ border: '1px solid rgba(128,128,128,0.25)' }}>
        <Typography variant="subtitle2">Setup commands · {env} (control plane, <code>ssho control-plane</code>) — in order, safe to re-run</Typography>
        <Typography variant="caption" color="textSecondary">
          Use them whenever the app does not exist yet in {nsOf(entity, env)}. Explained in detail in the Tech Docs tab of {repo}-gitops.
        </Typography>
        <SetupSteps steps={steps.filter(x => x.env === 'once' || x.env === env)} />
      </Box>}

      {isMaintainer && !platform && (
        <Box mt={3} p={2} borderRadius={12} style={{ border: '1px solid rgba(128,128,128,0.25)' }}>
          <Typography variant="subtitle2">Cluster access to secrets</Typography>
          <Typography variant="body2" color="textSecondary">
            The cluster reads this app's secrets from Infisical with its own read-only login, managed automatically.
            Renew it if it may have leaked, or when the CD tab's Status asks for it — nothing to copy, nothing to run.
          </Typography>
          <Box mt={1}><BusyButton size="small" variant="outlined" busy={renewing} busyLabel="Renewing…" onClick={newLogin}>Renew cluster access</BusyButton></Box>
          {esoCmd && (
            <CmdBox title="✓ Renewed — the cluster picks it up within 5 minutes (nothing to run). Follow it in the CD tab → Status." cmd={esoCmd} />
          )}
        </Box>
      )}

      <Dialog open={!!edit} onClose={busy ? undefined : () => setEdit(undefined)} maxWidth="sm" fullWidth>
        <DialogTitle>{edit?.isNew ? `Add secret · ${env}` : `Change ${edit?.name} · ${env}`}</DialogTitle>
        <DialogContent>
          {edit?.isNew && (
            <TextField fullWidth size="small" variant="outlined" margin="dense" label="Name" value={newName} error={!!newName && !VAR.test(newName)}
              onChange={e => setNewName(e.target.value.toUpperCase().replaceAll(/[^A-Z0-9_]/g, '_'))} helperText="A-Z 0-9 _ — becomes an environment variable" />
          )}
          <TextField fullWidth size="small" variant="outlined" margin="dense" label="Value" type="password" autoComplete="new-password"
            value={value} onChange={e => setValue(e.target.value)} helperText={`Written to the app's Infisical project / ${env}. Not stored in Backstage.`} />
          {env === 'prod' && <Typography variant="body2" style={{ color: STATUS.warning, marginTop: 8 }}>This changes PROD.</Typography>}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEdit(undefined)} disabled={busy}>Cancel</Button>
          <BusyButton color="primary" variant="contained" disableElevation busy={busy} busyLabel="Saving…" disabled={!value || (edit?.isNew && !VAR.test(newName))} onClick={save}>Save</BusyButton>
        </DialogActions>
      </Dialog>

      <Dialog open={!!del} onClose={busy ? undefined : () => setDel(undefined)} maxWidth="xs" fullWidth>
        <DialogTitle>Delete {del} · {env}?</DialogTitle>
        <DialogContent>
          <Typography variant="body2">The variable disappears from the pod after the next sync + restart. If the app needs it, it may fail to start.</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDel(undefined)} disabled={busy}>Cancel</Button>
          <BusyButton variant="contained" disableElevation busy={busy} busyLabel="Deleting…" style={{ background: STATUS.critical, color: '#fff' }} onClick={remove}>Delete</BusyButton>
        </DialogActions>
      </Dialog>
    </Box>
  );
};
