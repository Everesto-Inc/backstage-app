/**
 * everesto env template — "Create deployment" pre-fills the secrets from the app's own .env.example.
 *
 *   GET /api/everesto/apps/:repo/env-template   → { found, path, vars: [{ name, kind, required, hint, example }] }
 *
 * Convention for .env.example (repo root; values are EXAMPLES or defaults only, never real secrets).
 * Tags at the START of the comment decide where a variable goes; the rest of the comment is the hint:
 *   API_URL=https://x-dev.everesto.live   # config — plain env in the deployment (git), pre-filled with the value
 *   LOG_LEVEL=info                        # config, optional — may be removed
 *   DATABASE_URL=                         # secret — Infisical, required
 *   SENTRY_DSN=                           # secret, optional — may stay empty (CHANGE_ME in Infisical)
 *   API_KEY=                              # (no tag) = secret + required (the old convention, unchanged)
 * "optional" anywhere in the comment still makes a variable optional (older files).
 * Required variables must get a value to create the deployment — enforced here too, not only in the dialog.
 * Variables the Redis switch provides (REDIS_URL, REDIS_KEY_PREFIX) are exempt when Redis is ticked.
 */
import { Config } from '@backstage/config';
import { err } from './everestoCommon';
import { githubToken } from './everestoActions';
import { OWNER, allowed, appInfo, readFile } from './everestoManage';
import { ROLE } from './everestoRoles';

export const ENV_TEMPLATE_PATH = '.env.example';
const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

export type EnvKind = 'secret' | 'config';
export type EnvVar = { name: string; kind: EnvKind; required: boolean; hint?: string; example?: string };

const TAG_WORDS = ['config', 'secret', 'optional'];
const isWordChar = (c: string | undefined) => c !== undefined && /\w/.test(c);
const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);

/** Pure: the tag word starting at position i (a whole word, any case), if any. */
function tagAt(comment: string, i: number): string | undefined {
  const lower = comment.slice(i).toLowerCase();
  return TAG_WORDS.find(t => lower.startsWith(t) && !isWordChar(comment[i + t.length]));
}

/** Pure: the leading tags of a comment ("config, optional — …") and the hint that follows them.
 *  Plain string scanning (no backtracking regex): tag words, each followed by spaces / commas. */
export function commentTags(comment: string): { tags: Set<string>; hint: string } {
  const tags = new Set<string>();
  let i = 0;
  for (;;) {
    const tag = tagAt(comment, i);
    if (!tag) break;
    tags.add(tag);
    i += tag.length;
    while (comment[i] === ',' || isSpace(comment[i])) i++;
  }
  if (!tags.size) return { tags, hint: comment };
  let j = i;
  while (j < comment.length && (isSpace(comment[j]) || '—–:-,'.includes(comment[j]))) j++;
  return { tags, hint: comment.slice(j).trim() };
}

/** Pure: `NAME=value` / `export NAME=value` → [name, rest]; undefined when there is no `=` or the name has spaces. */
export function splitAssignment(line: string): [string, string] | undefined {
  let body = line;
  if (body.startsWith('export') && isSpace(body[6])) body = body.slice(6).trimStart();
  const eq = body.indexOf('=');
  if (eq < 0) return undefined;
  const name = body.slice(0, eq).trimEnd();
  if (!name || /\s/.test(name)) return undefined;
  return [name, body.slice(eq + 1)];
}

/** Pure: a quoted value ("…" or '…') and the comment after it; undefined when the value isn't quoted that way.
 *  Same result as /^(["'])(.*?)\1\s*(?:#\s*(.*))?$/ — the first closing quote followed by nothing or a comment. */
export function splitQuoted(value: string): { value: string; comment: string } | undefined {
  const q = value[0];
  if (q !== '"' && q !== "'") return undefined;
  for (let end = value.indexOf(q, 1); end >= 0; end = value.indexOf(q, end + 1)) {
    const after = value.slice(end + 1).trimStart();
    if (!after) return { value: value.slice(1, end), comment: '' };
    if (after.startsWith('#')) return { value: value.slice(1, end), comment: after.slice(1).trimStart() };
  }
  return undefined;
}

/** Pure: an unquoted value and its inline comment — the comment starts at a '#' that is first or after whitespace. */
export function splitInline(value: string): { value: string; comment: string } {
  for (let i = value.indexOf('#'); i >= 0; i = value.indexOf('#', i + 1)) {
    if (i === 0 || isSpace(value[i - 1])) return { value: value.slice(0, i).trim(), comment: value.slice(i + 1).trimStart() };
  }
  return { value, comment: '' };
}

/** Pure: parse a .env.example. Order kept; a repeated name keeps its last definition. */
export function parseEnvExample(text: string): { vars: EnvVar[]; ignored: string[] } {
  const byName = new Map<string, EnvVar>();
  const ignored: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = splitAssignment(line);
    if (!m || !NAME.test(m[0])) { ignored.push(line.slice(0, 80)); continue; }
    const [name, rest] = m;
    const parts = splitQuoted(rest.trim()) ?? splitInline(rest.trim()); // an inline comment needs whitespace before '#'
    const value = parts.value;
    const comment = parts.comment.trim();
    const { tags, hint } = commentTags(comment);
    byName.delete(name); // re-insert: last definition wins, at its position
    byName.set(name, {
      name,
      kind: tags.has('config') ? 'config' : 'secret',
      required: !tags.has('optional') && !/\boptional\b/i.test(comment),
      ...(hint ? { hint } : {}),
      ...(value ? { example: value } : {}),
    });
  }
  return { vars: [...byName.values()], ignored };
}

/** Pure: required variables without a value (exempt: what the Redis switch provides). */
export function missingRequired(vars: Pick<EnvVar, 'name' | 'required'>[], given: { name: string; value?: string }[], provided: readonly string[] = []) {
  const filled = new Set(given.filter(s => (s.value ?? '').trim()).map(s => s.name));
  return vars.filter(v => v.required && !provided.includes(v.name) && !filled.has(v.name)).map(v => v.name);
}

export async function readEnvTemplate(token: string, repo: string) {
  const text = await readFile(token, repo, ENV_TEMPLATE_PATH);
  if (text === undefined) return { found: false, path: ENV_TEMPLATE_PATH, vars: [] as EnvVar[], ignored: [] as string[] };
  return { found: true, path: ENV_TEMPLATE_PATH, ...parseEnvExample(text) };
}

/** Members of the app's space may read the template (names + hints only — it's a file in the repo anyway). */
export async function envTemplate(config: Config, repo: string, refs: string[]) {
  const token = await githubToken(config, OWNER);
  const { project } = await appInfo(token, repo);
  if (!allowed(refs, project, [...ROLE.MEMBER])) throw err(403, `only members of ${project} can read ${repo}'s template`);
  return { ...(await readEnvTemplate(token, repo)), url: `https://github.com/${OWNER}/${repo}/blob/main/${ENV_TEMPLATE_PATH}` };
}
