/**
 * GitHub topics of the PLATFORM repos = their catalog tags (part of the access sync, every 30 min).
 *
 * Platform entities (annotation everesto.live/protected: "true" — backstage-app, backstage-app-gitops, gitops-backstage,
 * loop) carry `metadata.tags` in the catalog; the sync makes the GitHub repo's topics exactly those tags, so the repos
 * are labelled the same way in Backstage and on GitHub. Tenant repos are left alone (their topics are the team's).
 * An entity without tags never wipes a repo's topics.
 */
import { gh } from './everestoActions';
import { OWNER } from './everestoManage';

type Report = { actions: string[]; warnings: string[] };

/** Pure: catalog tags → valid GitHub topics (lowercase a-z 0-9 -, max 50 chars, max 20, sorted, no duplicates). */
export function wantedTopics(tags: unknown): string[] {
  const list = (Array.isArray(tags) ? tags : []).map(t => String(t).toLowerCase().trim().replaceAll(/[^a-z0-9-]+/g, '-').replaceAll(/^-+|-+$/g, ''))
    .filter(t => t && t.length <= 50);
  return [...new Set(list)].sort((a, b) => a.localeCompare(b)).slice(0, 20);
}

/** Pure: repo of an entity in our org (github.com/project-slug Everesto-Inc/<repo>), else undefined. */
export function repoOf(e: { metadata?: { annotations?: Record<string, string> } }): string | undefined {
  const slug = e.metadata?.annotations?.['github.com/project-slug'] ?? '';
  const [owner, repo] = slug.split('/');
  return owner?.toLowerCase() === OWNER.toLowerCase() && repo ? repo : undefined;
}

export async function syncPlatformTopics(token: string, entities: any[], dryRun: boolean): Promise<Report> {
  const out: Report = { actions: [], warnings: [] };
  for (const e of entities) {
    if (e.metadata?.annotations?.['everesto.live/protected'] !== 'true') continue;
    const repo = repoOf(e);
    const want = wantedTopics(e.metadata?.tags);
    if (!repo || !want.length) continue;
    const cur = await gh(token, 'GET', `/repos/${OWNER}/${repo}/topics`);
    if (!cur.ok) { out.warnings.push(`GitHub topics: cannot read ${repo} (HTTP ${cur.status})`); continue; }
    const have = wantedTopics(cur.json?.names);
    if (have.join(',') === want.join(',')) continue;
    out.actions.push(`GitHub: topics of ${repo} → ${want.join(', ')}`);
    if (dryRun) continue;
    const r = await gh(token, 'PUT', `/repos/${OWNER}/${repo}/topics`, { names: want });
    if (!r.ok) out.warnings.push(`GitHub topics: cannot set ${repo} (HTTP ${r.status})`);
  }
  return out;
}
