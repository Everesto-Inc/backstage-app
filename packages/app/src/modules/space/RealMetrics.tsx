import { ReactNode } from 'react';
import { choose } from './choose';
import { StatusLine, summarize, useStatus } from './StatusChain';
import { Entity } from '@backstage/catalog-model';
import { useEveresto } from './api';
import { CdActions, RunBuild } from './CdActions';
import { Box, Grid, Link, Tooltip, Typography, makeStyles } from '@material-ui/core';
import CheckCircle from '@material-ui/icons/CheckCircle';
import ErrorIcon from '@material-ui/icons/Error';
import RemoveCircleOutline from '@material-ui/icons/RemoveCircleOutline';
import useAsync from 'react-use/esm/useAsync';
import { Insights, Run, StepResult, ago, fmtDuration, insightsTarget, isPlatformDeployment, nsOf, pipelinePath, useInsights } from './insights';
import { Meter, STATUS, Sparkline, StatTile } from '../tools/charts';
import { specText, when } from '../specText';

const useStyles = makeStyles(theme => ({
  metrics: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
    borderTop: `1px solid ${theme.palette.divider}`,
  },
  metric: {
    padding: theme.spacing(1.5, 2.5),
    borderRight: `1px solid ${theme.palette.divider}`,
    '&:last-child': { borderRight: 'none' },
    minWidth: 0,
  },
  mLabel: { fontSize: 12, color: theme.palette.text.secondary, fontWeight: 500 },
  mValue: { fontSize: 15, fontWeight: 650, display: 'flex', alignItems: 'center', gap: 4, marginTop: 2, flexWrap: 'wrap' },
  bars: { display: 'flex', alignItems: 'flex-end', gap: 3, height: 26, marginTop: 6 },
  bar: { width: 8, borderRadius: '3px 3px 0 0' },
}));

export const Good = ({ children }: { children: ReactNode }) => (
  <><CheckCircle style={{ fontSize: 16, color: STATUS.good }} />{children}</>
);
export const Bad = ({ children }: { children: ReactNode }) => (
  <><ErrorIcon style={{ fontSize: 16, color: STATUS.critical }} />{children}</>
);
const Muted = ({ children }: { children: ReactNode }) => (
  <Typography variant="body2" color="textSecondary" component="span">{children}</Typography>
);

/** Pure: the "Last main run" tile value. */
const lastRunValue = (last?: Run): ReactNode => {
  if (!last) return '—';
  return last.conclusion === 'success' ? <Good>Success</Good> : <Bad>Failed</Bad>;
};

/** Pure: the "Quality gate" tile value (0 lines of code = the gate means nothing). */
const gateValue = (empty: boolean, gate?: string): ReactNode => {
  if (empty) return <Muted>not meaningful</Muted>;
  if (gate === 'OK') return <Good>Passed</Good>;
  if (gate === 'ERROR') return <Bad>Failed</Bad>;
  return <Muted>no gate</Muted>;
};

const Metric = ({ label, children }: { label: ReactNode; children: ReactNode }) => {
  const c = useStyles();
  return (
    <div className={c.metric}>
      <div className={c.mLabel}>{label}</div>
      <div className={c.mValue}>{children}</div>
    </div>
  );
};

/** Last N runs as small bars: height = duration, colour = result (tooltip names it). */
export const RunBars = ({ runs }: { runs: Run[] }) => {
  const c = useStyles();
  const list = runs.slice(0, 12).reverse();
  const max = Math.max(...list.map(r => r.durationSec ?? 0), 1);
  return (
    <div className={c.bars} aria-label="last runs">
      {list.map(r => {
        const color = ({ success: STATUS.good, failure: STATUS.critical } as Record<string, string>)[r.conclusion ?? ''] ?? '#9e9e9e';
        return (
          <Tooltip key={r.id} title={`#${r.number} · ${r.conclusion ?? r.status} · ${fmtDuration(r.durationSec)} · ${r.event} · ${ago(r.createdAt)}`}>
            <Link href={r.url} target="_blank" rel="noopener">
              <div className={c.bar} style={{ height: Math.max(4, ((r.durationSec ?? 0) / max) * 26), background: color }} />
            </Link>
          </Tooltip>
        );
      })}
    </div>
  );
};

const scan = (r: StepResult, name: string) => {
  if (r === 'success') return <Good>{name}</Good>;
  if (r === 'failure') return <Bad>{name}</Bad>;
  return (
    <Tooltip title={r === 'skipped' ? 'skipped' : 'not reached in the last run (an earlier step failed)'}>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, opacity: 0.6 }}>
        <RemoveCircleOutline style={{ fontSize: 16 }} />{name}
      </span>
    </Tooltip>
  );
};

/** CI card row — real data (GitHub Actions + SonarQube + scanner steps). */
export const RealCiMetrics = ({ entity }: { entity: Entity }) => {
  const c = useStyles();
  const { value: d, loading, error } = useInsights(entity);
  if (loading) return <Box px={3} pb={2}><Muted>Loading pipeline data…</Muted></Box>;
  if (error) return <Box px={3} pb={2}><Bad>{error.message}</Bad></Box>;
  if (d?.problem) return <Box px={3} pb={2}><Bad>{d.problem}</Bad></Box>;
  if (!d?.exists || !(d.runs ?? []).length) return <Box px={3} pb={2}><Muted>No CI run yet — merge to main or click Run build.</Muted></Box>;
  const last = d.lastMainRun ?? d.runs?.[0];
  const commits = d.commitsPerDay ?? [];
  const s = d.sonar;
  const has = (k: string) => k in (d.scanners ?? {});
  return (
    <div className={c.metrics}>
      <Metric label={last ? <>Last build · <Link href={last.url} target="_blank" rel="noopener">#{last.number}</Link> · {ago(last.createdAt)} · {fmtDuration(last.durationSec)}</> : 'Last build'}>
        <Box width="100%">
          {choose([
            [!last, () => <Muted>no runs yet</Muted>],
            [last?.conclusion === 'success', () => <Good>Success</Good>],
            [last?.status !== 'completed', () => <Muted>running…</Muted>],
          ], () => <Bad>{`Failed${when(d.failedStep, ' · ', d.failedStep)}`}</Bad>)}
          {d.runs && d.runs.length > 0 && <RunBars runs={d.runs} />}
          <Box mt={0.5}><RunBuild repo={insightsTarget(entity).repo} project={specText(entity.spec?.system)} /></Box>
        </Box>
      </Metric>
      <Metric label={`Commits · 14 days · ${commits.reduce((a, b) => a + b.count, 0)}`}>
        <Box width="100%"><Sparkline height={26} format={v => `${v} commits`} data={commits.map(x => ({ t: x.day.slice(5), v: x.count }))} /></Box>
      </Metric>
      <Metric label="Test coverage · new code">
        {choose([
          [!s?.exists, () => <Muted>SonarQube not added</Muted>],
          [s?.error, () => <Bad>Unavailable</Bad>],
          [!s?.analysed, () => <Muted>waiting for first analysis</Muted>],
        ], () => (
            <Box width="100%">
              <Box display="flex" alignItems="baseline" style={{ gap: 8 }}>
                <span style={{ fontSize: 22, fontWeight: 700 }}>{s?.coverage ?? 0}%</span>
                {s?.newCoverage !== undefined && <Muted>new code {s.newCoverage}%</Muted>}
              </Box>
              <Meter value={s?.coverage ?? 0} target={70} />
            </Box>
          ))}
      </Metric>
      <Metric label={<>Quality gate {s?.url && <Link href={s.url} target="_blank" rel="noopener">· SonarQube</Link>}</>}>
        {choose([
          [!s?.exists || !s.analysed, () => <Muted>—</Muted>],
          [s?.gate === 'OK', () => <Good>{`Passed · ${s?.bugs ?? 0} bugs · ${s?.codeSmells ?? 0} smells`}</Good>],
        ], () => <Bad>{`Failed · ${s?.newIssues ?? 0} new issues`}</Bad>)}
      </Metric>
      <Metric label="Security scans · last main run">
        <Box display="flex" flexDirection="column" style={{ gap: 2, fontSize: 14 }}>
          {has('gitleaks') && scan(d.scanners!.gitleaks, 'Gitleaks · secrets')}
          {has('semgrep') && scan(d.scanners!.semgrep, 'Semgrep · code')}
          {has('trivyDeps') && scan(d.scanners!.trivyDeps, 'Trivy · dependencies')}
          {has('trivyImage') && scan(d.scanners!.trivyImage, 'Trivy · image')}
          {!has('gitleaks') && !has('semgrep') && !has('trivyDeps') && <Muted>No scanner added</Muted>}
        </Box>
      </Metric>
    </div>
  );
};

/** CD card row — real data (latest commit in the gitops folder). */
export const RealCdMetrics = ({ entity }: { entity: Entity }) => {
  const c = useStyles();
  const { value: d, loading, retry } = useInsights(entity);
  const status = useStatus(entity); // plain-language status chain (falls back to the ArgoCD badge)
  const project = specText(entity.spec?.system);
  const platform = isPlatformDeployment(entity); // Backstage itself: prod only, auto-sync, no Deploy / Promote buttons
  if (loading && !d) return <Box px={3} pb={2}><Muted>Loading…</Muted></Box>;
  const repo = insightsTarget(entity).repo;
  const dev = d?.envs?.dev;
  const prod = d?.envs?.prod;
  const argoBadge = (e: 'dev' | 'prod') => {
    const st = status.value?.find(x => x.env === e);
    if (st && summarize(st)) return <StatusLine env={st} />;
    const a = d?.argo?.[e];
    if (a === undefined || a === null) return null; // no cluster access (local) → no badge
    if (!a.exists) return <Box mt={0.5}><Muted>ArgoCD app {e}-{repo} not created yet</Muted></Box>;
    const good = a.sync === 'Synced' && a.health === 'Healthy';
    const bad = a.health === 'Degraded' || a.lastSyncPhase === 'Failed' || a.lastSyncPhase === 'Error';
    let color = bad ? STATUS.critical : STATUS.warning;
    if (good) color = STATUS.good;
    return (
      <Tooltip title={a.lastSyncMessage ?? ''}>
        <Box mt={0.5} style={{ fontSize: 13, fontWeight: 600, color }}>
          {a.sync ?? '?'} · {a.health ?? '?'}{a.lastSyncAt ? <span style={{ fontWeight: 400, opacity: 0.8 }}> · synced {ago(a.lastSyncAt)}</span> : null}
        </Box>
      </Tooltip>
    );
  };
  const env = (x?: { tag?: string; at?: string; url?: string }) =>
    x?.tag ? <span><code>{x.tag}</code> · {x.url ? <Link href={x.url} target="_blank" rel="noopener">{ago(x.at)}</Link> : ago(x.at)}</span> : <Muted>not created — first Promote creates it</Muted>;
  return (
    <>
      <div className={c.metrics}>
        {platform && (
          <Metric label={`prod · ns ${nsOf(entity, 'prod')} · auto-sync`}><Box>{env(prod)}{prod ? argoBadge('prod') : null}</Box></Metric>
        )}
        {!platform && <Metric label={`dev · ns ${nsOf(entity, 'dev')} · manual sync`}>
          <Box>
            {env(dev)}{argoBadge('dev')}
            {entity.metadata.annotations?.['everesto.live/url-dev'] && (
              <Box mt={0.5}><Link href={entity.metadata.annotations['everesto.live/url-dev']} target="_blank" rel="noopener">{entity.metadata.annotations['everesto.live/url-dev'].replace('https://', '')}</Link></Box>
            )}
          </Box>
        </Metric>}
        {!platform && <Metric label={`prod · ns ${nsOf(entity, 'prod')} · manual sync`}><Box>{env(prod)}{prod ? argoBadge('prod') : null}</Box></Metric>}
        <Metric label="GitOps repo">{d?.gitopsRepo ? <Link href={d.gitopsRepo} target="_blank" rel="noopener">{repo}-gitops</Link> : <Muted>—</Muted>}</Metric>
      </div>
      <Box px={3} py={1.5}>
        {platform ? (
          <Muted>
            Platform deployment: every green build on main is deployed automatically (CI bumps the tag in {repo}-gitops,
            ArgoCD syncs). Roll back = revert that tag commit. Details: this deployment's Tech Docs.
          </Muted>
        ) : (
          <CdActions repo={repo} project={project} devTag={dev?.tag} prodTag={prod?.tag} onChange={retry} />
        )}
      </Box>
    </>
  );
};

/** Fetch insights for many CI pipelines at once (project summary). */
const useManyInsights = (entities: Entity[]) => {
  const api = useEveresto();
  return useAsync(async () => {
    // one failing app must not hide the others → undefined for that one
    return Promise.all(entities.map(e => api('GET', pipelinePath(e)).then(r => r as Insights, () => undefined)));
  }, [entities.map(e => e.metadata.name).join(',')]);
};

/** Project summary tiles — real data. */
export const RealSummary = ({ ci }: { ci: Entity[] }) => {
  const { value, loading } = useManyInsights(ci);
  if (loading || !value) return null;
  const list = value.filter((x): x is Insights => Boolean(x?.exists));
  const commits = Array.from({ length: 14 }, (_, i) => list.reduce((n, x) => n + (x.commitsPerDay?.[i]?.count ?? 0), 0));
  const days = list[0]?.commitsPerDay?.map(d => d.day.slice(5)) ?? [];
  const lastRuns = list.map(x => x.lastMainRun ?? x.runs?.[0]).filter(Boolean) as Run[];
  const failing = lastRuns.filter(r => r.status === 'completed' && r.conclusion !== 'success').length;
  const runs14 = list.flatMap(x => x.runs ?? []).filter(r => Date.now() - Date.parse(r.createdAt) < 14 * 864e5 && r.status === 'completed');
  const okRate = runs14.length ? Math.round((runs14.filter(r => r.conclusion === 'success').length / runs14.length) * 100) : undefined;
  const scanFails = list.reduce((n, x) => n + Object.values(x.scanners ?? {}).filter(v => v === 'failure').length, 0);
  const gateFails = list.filter(x => x.sonar?.analysed && x.sonar.gate && x.sonar.gate !== 'OK').length;
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} sm={6} md={3}>
        <StatTile label="Commits · 14 days" value={commits.reduce((a, b) => a + b, 0)}>
          <Sparkline format={v => `${v} commits`} data={commits.map((v, i) => ({ t: days[i] ?? '', v }))} />
        </StatTile>
      </Grid>
      <Grid item xs={12} sm={6} md={3}>
        <StatTile label="Builds · last run of each pipeline" value={failing === 0 ? <Good>All green</Good> : <Bad>{`${failing} failing`}</Bad>} delta={`${lastRuns.length} CI pipelines`} />
      </Grid>
      <Grid item xs={12} sm={6} md={3}>
        <StatTile label="Success rate · 14 days" value={okRate === undefined ? '—' : `${okRate} %`} delta={`${runs14.length} runs`} />
      </Grid>
      <Grid item xs={12} sm={6} md={3}>
        <StatTile
          label="Needs attention"
          value={failing + scanFails + gateFails === 0 ? <Good>Nothing</Good> : <Bad>{`${failing + scanFails + gateFails} items`}</Bad>}
          delta={`${failing} failing builds · ${scanFails} failed scans · ${gateFails} failed gates`}
        />
      </Grid>
    </Grid>
  );
};

/** Application → CI tab: real runs (GitHub Actions). */
export const RealCiTab = ({ entity }: { entity: Entity }) => {
  const { value: d, loading, error } = useInsights(entity);
  if (loading) return <Muted>Loading…</Muted>;
  if (error || !d?.exists) return <Muted>No pipeline data yet.</Muted>;
  const runs = (d.runs ?? []).filter(r => r.status === 'completed');
  const ok = runs.filter(r => r.conclusion === 'success').length;
  const durs = runs.map(r => r.durationSec ?? 0).sort((a, b) => a - b);
  const median = durs.length ? durs[Math.floor(durs.length / 2)] : undefined;
  const last = d.lastMainRun ?? d.runs?.[0];
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} md={4}><StatTile label={`Success rate · last ${runs.length} runs`} value={runs.length ? `${Math.round((ok / runs.length) * 100)} %` : '—'} /></Grid>
      <Grid item xs={12} md={4}><StatTile label="Median duration" value={fmtDuration(median)} /></Grid>
      <Grid item xs={12} md={4}>
        <StatTile label="Last main run" value={lastRunValue(last)} delta={last ? `#${last.number} · ${ago(last.createdAt)}${when(d.failedStep, ' · failed at: ', d.failedStep)}` : undefined} />
      </Grid>
      <Grid item xs={12}>
        <Box p={2} borderRadius={12} style={{ border: '1px solid rgba(128,128,128,0.25)' }}>
          <Typography variant="subtitle2" gutterBottom>Runs · duration and result (newest right)</Typography>
          <RunBars runs={d.runs ?? []} />
          <Box mt={2} style={{ fontSize: 13 }}>
            {(d.runs ?? []).slice(0, 10).map(r => (
              <Box key={r.id} display="flex" style={{ gap: 12, padding: '4px 0', borderTop: '1px solid rgba(128,128,128,0.15)' }}>
                <span style={{ width: 70 }}>{choose([[r.conclusion === 'success', () => <Good>ok</Good>], [r.conclusion === 'failure', () => <Bad>fail</Bad>]], () => <Muted>{r.status}</Muted>)}</span>
                <Link href={r.url} target="_blank" rel="noopener" style={{ width: 50 }}>#{r.number}</Link>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.title}</span>
                <Muted>{r.event} · {r.actor}</Muted>
                <span style={{ width: 70, textAlign: 'right' }}>{fmtDuration(r.durationSec)}</span>
                <Muted>{ago(r.createdAt)}</Muted>
              </Box>
            ))}
          </Box>
        </Box>
      </Grid>
    </Grid>
  );
};

/** Application → Security tab: real scanner results + SonarQube security measures. */
export const RealSecurityTab = ({ entity }: { entity: Entity }) => {
  const { value: d, loading } = useInsights(entity);
  if (loading) return <Muted>Loading…</Muted>;
  const sc = d?.scanners ?? {};
  const s = d?.sonar;
  const rows: [string, string, StepResult | 'n/a'][] = [
    ['Gitleaks', 'secrets committed to the repo', 'gitleaks' in sc ? sc.gitleaks : 'n/a'],
    ['Semgrep', 'code security (SAST)', 'semgrep' in sc ? sc.semgrep : 'n/a'],
    ['Trivy', 'vulnerable dependencies', 'trivyDeps' in sc ? sc.trivyDeps : 'n/a'],
    ['Trivy', 'container image (OS + libraries)', 'trivyImage' in sc ? sc.trivyImage : 'n/a'],
  ];
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} md={4}><StatTile label="SonarQube · vulnerabilities" value={s?.analysed ? s.vulnerabilities ?? 0 : '—'} /></Grid>
      <Grid item xs={12} md={4}><StatTile label="SonarQube · security hotspots to review" value={s?.analysed ? s.hotspots ?? 0 : '—'} /></Grid>
      <Grid item xs={12} md={4}><StatTile label="Scans failing · last main run" value={Object.values(sc).filter(v => v === 'failure').length} delta={d?.failedStep ? `stopped at: ${d.failedStep}` : undefined} /></Grid>
      <Grid item xs={12}>
        <Box p={2} borderRadius={12} style={{ border: '1px solid rgba(128,128,128,0.25)' }}>
          <Typography variant="subtitle2" gutterBottom>Scanners · result of the last run on main</Typography>
          {rows.map(([tool, what, r]) => (
            <Box key={tool + what} display="flex" alignItems="center" style={{ gap: 12, padding: '6px 0', borderTop: '1px solid rgba(128,128,128,0.15)' }}>
              <b style={{ width: 90 }}>{tool}</b>
              <span style={{ flex: 1 }}>{what}</span>
              {r === 'n/a' ? <Muted>not added</Muted> : <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>{scan(r, ({ success: 'passed', failure: 'failed — see the run log' } as Record<string, string>)[String(r)] ?? 'not reached')}</span>}
            </Box>
          ))}
          {d?.lastMainRun && <Box mt={1}><Link href={d.lastMainRun.url} target="_blank" rel="noopener">Open run #{d.lastMainRun.number} on GitHub</Link></Box>}
        </Box>
      </Grid>
    </Grid>
  );
};

/** Application → Quality tab: SonarQube measures of main, or the reason there are none (never an empty card). */
export const RealQualityTab = ({ entity }: { entity: Entity }) => {
  const { value: d, loading, error } = useInsights(entity);
  if (loading) return <Muted>Loading…</Muted>;
  const s = d?.sonar;
  const key = entity.metadata.annotations?.['sonarqube.org/project-key'];
  const open = s?.url && <Link href={s.url} target="_blank" rel="noopener">Open in SonarQube</Link>;
  const note = (title: string, text: ReactNode) => (
    <Box p={2} borderRadius={12} style={{ border: '1px dashed rgba(128,128,128,0.4)' }}>
      <Typography variant="subtitle2" gutterBottom>{title}</Typography>
      <Typography variant="body2" color="textSecondary">{text}</Typography>
    </Box>
  );
  if (error || !s) return note('SonarQube data unavailable', error ? String(error.message ?? error) : 'Backstage got no answer about SonarQube for this application — try again in a minute.');
  if (s.error) return note('SonarQube did not answer', <>{s.error} {open}</>);
  if (!s.exists) {
    return note(`SonarQube project ${key} not found`, <>It is created by the first CI run on main with the SonarQube step — run a build
      (pipeline card → <b>Run build</b>). If builds already ran, check the <b>SonarQube</b> step in the last run's log. {open}</>);
  }
  if (!s.analysed && d?.scanners?.sonarqube === 'skipped') {
    return note('CI skipped SonarQube — the repository had no SONAR_TOKEN', <>The access sync (every 30 min, or <b>Sync now</b> on the
      space's Members tab) stores a new token for every application that misses one. Then <b>Run build</b> on the pipeline card — that run
      uploads the first analysis. {open}</>);
  }
  if (!s.analysed) return note('Not analysed yet', <>The project exists but no analysis has finished — the next CI run on main fills this tab. {open}</>);
  const num = (n?: number) => n ?? '—';
  const pctv = (n?: number) => (n === undefined ? '—' : `${n.toFixed(1)} %`);
  const debtText = (m: number) => {
    if (m >= 480) return `${Math.round(m / 480)} d`; // SonarQube: 1 day = 8 h
    if (m >= 60) return `${Math.round(m / 60)} h`;
    return `${m} min`;
  };
  const debt = s.debtMinutes === undefined ? '—' : debtText(s.debtMinutes);
  // an analysis that read no source file "passes" with zeros everywhere — say so instead of showing a green gate
  const empty = !s.lines;
  return (
    <Grid container spacing={2}>
      {empty && (
        <Grid item xs={12}>
          {note('SonarQube read no source code — these numbers mean nothing yet', <>The last analysis indexed <b>0 lines of code</b>{' '}
            (only tests, or nothing). Tell SonarQube where the code is: <code>sonar.sources</code> (and <code>sonar.tests</code>) in the
            repository's <code>sonar-project.properties</code>, e.g. <code>sonar.sources=app</code> · <code>sonar.tests=tests</code> —
            then the next CI run on main analyses it. {open}</>)}
        </Grid>
      )}
      <Grid item xs={12} md={4}>
        <StatTile label="Quality gate" value={gateValue(empty, s.gate)}
          delta={<>{s.lastAnalysis ? `analysed ${ago(s.lastAnalysis)}` : ''} · {open}</>} />
      </Grid>
      <Grid item xs={12} md={4}><StatTile label="Coverage · overall" value={pctv(s.coverage)} delta={s.newCoverage === undefined ? undefined : `new code: ${s.newCoverage.toFixed(1)} %`} /></Grid>
      <Grid item xs={12} md={4}><StatTile label="New issues · new code" value={num(s.newIssues)} delta={s.lines === undefined ? undefined : `${s.lines.toLocaleString()} lines of code`} /></Grid>
      <Grid item xs={6} md={2}><StatTile label="Bugs" value={num(s.bugs)} /></Grid>
      <Grid item xs={6} md={2}><StatTile label="Vulnerabilities" value={num(s.vulnerabilities)} /></Grid>
      <Grid item xs={6} md={2}><StatTile label="Hotspots to review" value={num(s.hotspots)} /></Grid>
      <Grid item xs={6} md={2}><StatTile label="Code smells" value={num(s.codeSmells)} /></Grid>
      <Grid item xs={6} md={2}><StatTile label="Duplication" value={pctv(s.duplication)} /></Grid>
      <Grid item xs={6} md={2}><StatTile label="Technical debt" value={debt} /></Grid>
    </Grid>
  );
};

/** Application → Code tab (real): repo facts, open pull requests, languages, latest commits on main. */
export const RealCodeTab = ({ entity }: { entity: Entity }) => {
  const { value: d, loading } = useInsights(entity);
  if (loading) return <Muted>Loading…</Muted>;
  const c = d?.code;
  if (!c) return <Muted>Repository not found.</Muted>;
  const box = { p: 2, borderRadius: 12, style: { border: '1px solid rgba(128,128,128,0.25)' } } as const;
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} md={3}><StatTile label="Repository" value={<Link href={d?.repoUrl} target="_blank" rel="noopener" style={{ fontSize: 18 }}>{insightsTarget(entity).repo}</Link>} delta={`${c.visibility} · default branch ${c.defaultBranch}`} /></Grid>
      <Grid item xs={12} md={3}><StatTile label="Open pull requests" value={c.openPulls.length} delta={c.openPulls.length ? `oldest ${ago(c.openPulls.at(-1)?.createdAt)}` : 'none open'} /></Grid>
      <Grid item xs={12} md={3}><StatTile label="Last push" value={<span style={{ fontSize: 18 }}>{ago(c.pushedAt)}</span>} delta={`${(d?.commitsPerDay ?? []).reduce((a, b) => a + b.count, 0)} commits on main · 14 days`} /></Grid>
      <Grid item xs={12} md={3}><StatTile label="Languages" value={<span style={{ fontSize: 16 }}>{c.languages.slice(0, 3).map(l => `${l.name} ${l.pct}%`).join(' · ') || '—'}</span>} /></Grid>
      <Grid item xs={12} md={6}>
        <Box {...box}>
          <Typography variant="subtitle2" gutterBottom>Latest commits on {c.defaultBranch}</Typography>
          {c.lastCommits.length === 0 && <Muted>none in the last 14 days</Muted>}
          {c.lastCommits.map(x => (
            <Box key={x.sha} display="flex" style={{ gap: 10, padding: '5px 0', borderTop: '1px solid rgba(128,128,128,0.15)', fontSize: 14 }}>
              <Link href={x.url} target="_blank" rel="noopener"><code>{x.sha}</code></Link>
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.message}</span>
              <Muted>{x.author} · {ago(x.at)}</Muted>
            </Box>
          ))}
        </Box>
      </Grid>
      <Grid item xs={12} md={6}>
        <Box {...box}>
          <Typography variant="subtitle2" gutterBottom>Open pull requests</Typography>
          {c.openPulls.length === 0 && <Muted>none</Muted>}
          {c.openPulls.map(p => (
            <Box key={p.number} display="flex" style={{ gap: 10, padding: '5px 0', borderTop: '1px solid rgba(128,128,128,0.15)', fontSize: 14 }}>
              <Link href={p.url} target="_blank" rel="noopener">#{p.number}</Link>
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.draft ? '[draft] ' : ''}{p.title}</span>
              <Muted>{p.author} · {ago(p.createdAt)}</Muted>
            </Box>
          ))}
        </Box>
      </Grid>
    </Grid>
  );
};

/** Application → Image tab (real): images in ghcr.io (last 5 main builds), where each one runs, pull command. */
export const RealImageTab = ({ entity }: { entity: Entity }) => {
  const { value: d, loading } = useInsights(entity);
  if (loading) return <Muted>Loading…</Muted>;
  const image = entity.metadata.annotations?.['everesto.live/image'];
  const imgs = d?.images ?? [];
  const where = (tag: string) => [d?.envs?.dev?.tag === tag && 'dev', d?.envs?.prod?.tag === tag && 'prod'].filter(Boolean).join(' + ');
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} md={4}><StatTile label="Image" value={<span style={{ fontSize: 15, wordBreak: 'break-all' }}>{image ?? '—'}</span>} delta="linux/arm64 · scanned by Trivy before push" /></Grid>
      <Grid item xs={12} md={4}><StatTile label="Newest tag" value={<span style={{ fontSize: 18 }}>{imgs[0]?.tag ?? '—'}</span>} delta={imgs[0] ? ago(imgs[0].at) : 'no build on main yet'} /></Grid>
      <Grid item xs={12} md={4}><StatTile label="Deployed" value={<span style={{ fontSize: 16 }}>{d?.envs?.dev?.tag ? `dev ${d.envs.dev.tag}` : 'not deployed'}</span>} delta={d?.envs?.prod?.tag ? `prod ${d.envs.prod.tag}` : 'no prod yet'} /></Grid>
      <Grid item xs={12}>
        <Box p={2} borderRadius={12} style={{ border: '1px solid rgba(128,128,128,0.25)' }}>
          <Typography variant="subtitle2" gutterBottom>Tags in ghcr.io (CI keeps the last 5)</Typography>
          {imgs.length === 0 && <Muted>none yet</Muted>}
          {imgs.map(i => (
            <Box key={i.tag} display="flex" alignItems="center" style={{ gap: 12, padding: '6px 0', borderTop: '1px solid rgba(128,128,128,0.15)', fontSize: 14 }}>
              <code style={{ width: 110 }}>{i.tag}</code>
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{i.title}</span>
              {where(i.tag) && <span style={{ fontWeight: 600, color: STATUS.good }}>{where(i.tag)}</span>}
              <Muted>{ago(i.at)}</Muted>
              <Link href={i.url} target="_blank" rel="noopener">build</Link>
            </Box>
          ))}
          {image && imgs[0] && <Box mt={1.5}><Muted>Pull: </Muted><code>docker pull {image}:{imgs[0].tag}</code></Box>}
        </Box>
      </Grid>
    </Grid>
  );
};
