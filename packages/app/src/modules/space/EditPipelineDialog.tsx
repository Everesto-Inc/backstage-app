import { useState } from 'react';
import { useEveresto } from './api';
import { BusyBar, BusyButton, SLOW_HINT } from './Busy';
import { Entity, stringifyEntityRef } from '@backstage/catalog-model';
import { useApi } from '@backstage/core-plugin-api';
import { toastApiRef } from '@backstage/frontend-plugin-api';
import { catalogApiRef } from '@backstage/plugin-catalog-react';
import {
  Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, Divider,
  FormControlLabel, Radio, RadioGroup, TextField, Typography,
} from '@material-ui/core';
import DeleteForever from '@material-ui/icons/DeleteForever';
import { useNavigate } from 'react-router-dom';
import { TOOLS, toolState } from '../tools/tools';
import { useSpaceRole } from './data';
import { ToolLogo } from '../tools/ToolLogo';
import { STATUS } from '../tools/charts';
import { specText } from '../specText';

/**
 * Edit pipeline — REAL: saves tool switches (backend POST /api/everesto/apps/:repo/tools) and
 * deletes the whole application (POST /api/everesto/apps/:repo/delete, owners only).
 */

/** Pure: one pending change in words — Loop v1.1 switches, else added / removed stages. */
const describeChange = (c: { key: string; on: boolean }, v11: boolean) => {
  const onOff = c.on ? 'on' : 'off';
  const addRemove = c.on ? 'add' : 'remove';
  return v11 && c.key !== 'dependabot' ? `switch ${c.key} ${onOff}` : `${addRemove} the ${c.key} stage`;
};
export const SWITCHABLE: Record<string, 'sonarqube' | 'semgrep' | 'dependabot'> = {
  quality: 'sonarqube',
  semgrep: 'semgrep',
  dependabot: 'dependabot',
};
const ALWAYS_ON = new Set(['secrets-scan', 'trivy', 'registry']);

type Trivy = 'enforce' | 'report';
type Extra = { key: 'tests' | 'lint' | 'trivy'; text: string };

/** Platform systems (Backstage itself, Loop) are never deletable from Backstage. */
const isPlatformSystem = (project: string, annotations?: Record<string, string>) =>
  ['backstage', 'loop'].includes(project) || annotations?.['everesto.live/protected'] === 'true';

/** Pure: Loop v1.1+ is one call with switches — tests and Trivy mode exist only there. */
const loopSettings = (annotations: Record<string, string>): { loopVersion: string; v11: boolean; initialTests: boolean; initialLint: boolean; initialTrivy: Trivy } => ({
  loopVersion: annotations['everesto.live/loop'] ?? '',
  v11: /^v(1\.([1-9]|\d{2,})|[2-9])/.test(annotations['everesto.live/loop'] ?? ''),
  initialTests: annotations['everesto.live/tests'] !== 'off',
  initialLint: annotations['everesto.live/lint'] === 'on',
  initialTrivy: annotations['everesto.live/trivy'] === 'report' ? 'report' : 'enforce',
});

const TRIVY_TEXT: Record<Trivy, string> = {
  report: 'report only (findings no longer fail the build)',
  enforce: 'enforce (vulnerabilities fail the build again)',
};

type Flags = { tests: boolean; lint: boolean; trivy: Trivy };

/** Pure: the v1.1+ switches that changed (tests, lint, Trivy mode), in words. */
const extraChanges = (now: Flags, was: Flags): Extra[] => {
  const { tests, lint, trivy } = now;
  const out: Extra[] = [];
  if (tests !== was.tests) out.push({ key: 'tests', text: `${tests ? 'turn on' : 'turn off'} tests + coverage` });
  if (lint !== was.lint) out.push({ key: 'lint', text: `${lint ? 'turn on' : 'turn off'} lint (ruff / hadolint) — upgrades the pipeline to Loop v1.2` });
  if (trivy !== was.trivy) out.push({ key: 'trivy', text: `Trivy: ${TRIVY_TEXT[trivy]}` });
  return out;
};

/** Pure: the request body of a pipeline change — only what changed. */
const toolsBody = (changes: { key: string; on: boolean }[], extra: Extra[], { tests, lint, trivy }: Flags) => ({
  ...Object.fromEntries(changes.map(c => [c.key, c.on])),
  ...(extra.some(x => x.key === 'tests') ? { tests } : {}),
  ...(extra.some(x => x.key === 'lint') ? { lint } : {}),
  ...(extra.some(x => x.key === 'trivy') ? { trivy } : {}),
});

export const EditPipelineDialog = ({ entity, onClose, preset, repoOnly }: { entity: Entity; onClose: () => void; preset?: { id: string; on: boolean }; repoOnly?: boolean }) => {
  const catalogApi = useApi(catalogApiRef);
  const toastApi = useApi(toastApiRef);
  const navigate = useNavigate();

  const repo = entity.metadata.name;
  const project = specText(entity.spec?.system);
  const sonarKey = entity.metadata.annotations?.['sonarqube.org/project-key'];
  const role = useSpaceRole(project); // includes entity admins
  const canEdit = role.maintainer;
  // platform systems (Backstage itself, Loop) are never deletable from Backstage
  const isProtected = isPlatformSystem(project, entity.metadata.annotations);
  const canDelete = !isProtected && role.manager; // delete application: managers (incl. entity managers) + owner

  // repository only (no CI): nothing to switch, just Delete
  const tools = repoOnly ? [] : TOOLS.filter(t => t.stage === 'ci' && (t.id in SWITCHABLE || ALWAYS_ON.has(t.id)));
  const initial = Object.fromEntries(tools.map(t => [t.id, toolState(entity, t).kind !== 'missing']));
  const [checked, setChecked] = useState<Record<string, boolean>>(preset ? { ...initial, [preset.id]: preset.on } : initial);
  const [busyAction, setBusyAction] = useState<'save' | 'delete' | undefined>();
  const busy = !!busyAction;
  const [confirmDelete, setConfirmDelete] = useState('');
  const [result, setResult] = useState<{ done: string[]; warn?: string[] } | undefined>();

  // Loop v1.1+: the pipeline is one call with switches — tests and Trivy mode exist only there
  const { loopVersion, v11, initialTests, initialLint, initialTrivy } = loopSettings(entity.metadata.annotations ?? {});
  const [tests, setTests] = useState(initialTests);
  const [lint, setLint] = useState(initialLint);
  const [trivy, setTrivy] = useState<Trivy>(initialTrivy);

  const changes = Object.entries(SWITCHABLE)
    .filter(([id]) => checked[id] !== initial[id])
    .map(([id, key]) => ({ id, key, on: checked[id] }));
  const extra = v11 ? extraChanges({ tests, lint, trivy }, { tests: initialTests, lint: initialLint, trivy: initialTrivy }) : [];
  const hasChanges = changes.length + extra.length > 0;
  const removingSonar = changes.some(c => c.key === 'sonarqube' && !c.on);

  const api = useEveresto();
  const call = (path: string, body: unknown) => api('POST', `/apps/${encodeURIComponent(repo)}/${path}`, body);

  const save = async () => {
    setBusyAction('save');
    try {
      const out = await call('tools', toolsBody(changes, extra, { tests, lint, trivy }));
      await catalogApi.refreshEntity(stringifyEntityRef(entity)).catch(() => {});
      setResult(out);
      toastApi.post({ title: `Pipeline of ${repo} saved — CI runs with the new settings`, status: 'success', timeout: 5000 });
    } catch (e: any) {
      toastApi.post({ title: `Save failed: ${e.message}`, status: 'danger' });
    } finally { setBusyAction(undefined); }
  };

  const del = async () => {
    setBusyAction('delete');
    try {
      const out = await call('delete', { confirm: repo });
      setResult(out);
      toastApi.post({ title: `Application ${repo} deleted`, status: 'success', timeout: 5000 });
    } catch (e: any) {
      toastApi.post({ title: `Delete failed: ${e.message}`, status: 'danger' });
    } finally { setBusyAction(undefined); }
  };

  if (result) {
    return (
      <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
        <DialogTitle>Done · {repo}</DialogTitle>
        <DialogContent>
          <Box component="ul" pl={3} m={0} style={{ lineHeight: 1.8 }}>
            {result.done.map(d => <li key={d}>{d}</li>)}
          </Box>
          {result.warn?.map(w => <Typography key={w} variant="body2" style={{ color: STATUS.warning, marginTop: 8 }}>⚠ {w}</Typography>)}
        </DialogContent>
        <DialogActions>
          <Button color="primary" onClick={() => { onClose(); if (confirmDelete === repo) navigate(`/catalog/default/system/${project}`); }}>Close</Button>
        </DialogActions>
      </Dialog>
    );
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{repoOnly ? 'Edit repository' : 'Edit pipeline'} · {repo}</DialogTitle>
      <Box px={3}><BusyBar busy={busy} hint={busyAction === 'delete' ? `${SLOW_HINT} (repo, SonarQube, deployment, catalog)` : 'Saving the pipeline settings…'} /></Box>
      <DialogContent>
        {tools.map(t => {
          const locked = ALWAYS_ON.has(t.id) || !canEdit;
          return (
            <Box key={t.id} display="flex" alignItems="center" style={{ gap: 12 }} py={0.5}>
              <ToolLogo tool={t} size={32} />
              <FormControlLabel
                control={<Checkbox color="primary" checked={ALWAYS_ON.has(t.id) || !!checked[t.id]} disabled={locked || busy}
                  onChange={e => setChecked({ ...checked, [t.id]: e.target.checked })} />}
                label={<span><b>{t.name}</b>{' '}
                  <Typography component="span" variant="caption" color="textSecondary">
                    {ALWAYS_ON.has(t.id) ? 'always on (Loop guard)' : t.description}
                  </Typography></span>}
              />
            </Box>
          );
        })}
        {!repoOnly && v11 && (
          <Box mt={1}>
            <FormControlLabel
              control={<Checkbox color="primary" checked={tests} disabled={!canEdit || busy} onChange={e => setTests(e.target.checked)} />}
              label={<span><b>Tests + coverage</b>{' '}<Typography component="span" variant="caption" color="textSecondary">install, run the tests, coverage for SonarQube</Typography></span>} />
            <FormControlLabel
              control={<Checkbox color="primary" checked={lint} disabled={!canEdit || busy} onChange={e => setLint(e.target.checked)} />}
              label={<span><b>Lint</b>{' '}<Typography component="span" variant="caption" color="textSecondary">python: ruff · every stack: hadolint on the Dockerfile — runs in parallel with the other checks</Typography></span>} />
            <Typography variant="subtitle2" style={{ marginTop: 8 }}>Trivy — always scans dependencies and the image</Typography>
            <RadioGroup row value={trivy} onChange={e => setTrivy(e.target.value as Trivy)}>
              <FormControlLabel value="enforce" disabled={!canEdit || busy} control={<Radio color="primary" />} label="Enforce — vulnerabilities fail the build" />
              <FormControlLabel value="report" disabled={!canEdit || busy} control={<Radio color="primary" />} label="Report only" />
            </RadioGroup>
            {trivy === 'report' && <Typography variant="caption" style={{ color: STATUS.warning }}>Report only: findings are shown but never block — the scorecard flags this pipeline.</Typography>}
          </Box>
        )}
        {!repoOnly && !v11 && (
          <Typography variant="caption" color="textSecondary" component="div" style={{ marginTop: 8 }}>
            Loop {loopVersion || 'v1.0'}: the Tests and Trivy (enforce / report) switches need Loop v1.1.
          </Typography>
        )}
        {repoOnly && <Typography variant="body2" color="textSecondary">Repository only — no CI pipeline, no tools.</Typography>}
        {!canEdit && !repoOnly && <Typography variant="body2" color="textSecondary">Only maintainers and managers of {project} can change tools.</Typography>}
        {hasChanges && (
          <Box mt={2}>
            <Typography variant="body2" paragraph style={{ marginBottom: 4 }}>Saving will:</Typography>
            <Box component="ul" pl={3} m={0} style={{ lineHeight: 1.7, fontSize: 14 }}>
              {changes.map(c => <li key={c.id}>{describeChange(c, v11)} — one commit to <code>ci.yml</code> + <code>catalog-info.yaml</code>{c.key === 'dependabot' ? ' + .github/dependabot.yml' : ''}</li>)}
              {extra.map(x => <li key={x.key}>{x.text} — one commit to <code>ci.yml</code> + <code>catalog-info.yaml</code></li>)}
              {changes.some(c => c.key === 'sonarqube' && c.on) && <li>create the SonarQube project + token (secret SONAR_TOKEN)</li>}
              {removingSonar && <li style={{ color: STATUS.critical }}><b>DELETE SonarQube project {sonarKey ?? repo}</b> with all its history + secret SONAR_TOKEN</li>}
              <li>CI runs once with the new settings and deploys the result</li>
            </Box>
          </Box>
        )}

        {isProtected && (
          <Typography variant="body2" color="textSecondary" style={{ marginTop: 16 }}>
            Platform · protected — this cannot be deleted from Backstage (by anyone).
          </Typography>
        )}
        {canDelete && (
          <Box mt={3}>
            <Divider />
            <Typography variant="subtitle2" style={{ color: STATUS.critical, marginTop: 16 }}>Delete application</Typography>
            <Typography variant="body2" color="textSecondary" paragraph>
              Permanently deletes: GitHub repo <b>Everesto-Inc/{repo}</b> (code, Actions, secrets), SonarQube project
              {sonarKey ? <> <b>{sonarKey}</b></> : ''}, its deployment (<b>{repo}-gitops</b> repo + Infisical project + identity),
              and the catalog entry. Kept: images in ghcr.io. Cannot be undone. Type <b>{repo}</b> to confirm.
            </Typography>
            <Box display="flex" style={{ gap: 12 }} alignItems="center">
              <TextField size="small" variant="outlined" placeholder={repo} value={confirmDelete} disabled={busy}
                onChange={e => setConfirmDelete(e.target.value)} style={{ flex: 1 }} />
              <BusyButton variant="contained" busy={busyAction === 'delete'} busyLabel="Deleting…" disabled={busy || confirmDelete !== repo} startIcon={<DeleteForever />}
                style={confirmDelete === repo ? { background: STATUS.critical, color: '#fff' } : undefined} onClick={del}>
                Delete
              </BusyButton>
            </Box>
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <BusyButton color="primary" variant="contained" busy={busyAction === 'save'} busyLabel="Saving…" disabled={busy || !canEdit || !hasChanges} onClick={save}>
          Save
        </BusyButton>
      </DialogActions>
    </Dialog>
  );
};
