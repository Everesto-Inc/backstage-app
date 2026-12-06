/**
 * Test helper: a fake network for the backend modules. Every outgoing `fetch` (GitHub, Infisical, Grafana,
 * SonarQube, the cluster) is answered from a route table, and every request is recorded — so a test reads
 * "GitHub answers X" and then checks what the code did. Unknown requests get 404 (like a missing object).
 */
type Req = { method: string; url: string; body: any };
type Route = { method?: string; // '*' or omitted = any method
  url: string | RegExp; status?: number; body?: unknown | ((req: Req) => unknown); once?: boolean };

export function fakeNet(routes: Route[] = []) {
  const table = [...routes];
  const calls: Req[] = [];
  const fn = jest.fn(async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    const method = String(init?.method ?? 'GET').toUpperCase();
    let body: any = init?.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* form or text body */ } }
    if (body instanceof URLSearchParams) body = Object.fromEntries(body);
    const req = { method, url, body };
    calls.push(req);
    const i = table.findIndex(r => (!r.method || r.method === '*' || r.method === method) && (typeof r.url === 'string' ? url.includes(r.url) : r.url.test(url)));
    const route = i >= 0 ? table[i] : undefined;
    if (route?.once) table.splice(i, 1);
    const status = route ? route.status ?? 200 : 404;
    const out = route ? (typeof route.body === 'function' ? (route.body as (r: Req) => unknown)(req) : route.body) : { message: 'Not Found' };
    const text = out === undefined ? '' : typeof out === 'string' ? out : JSON.stringify(out);
    return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => (text ? JSON.parse(text) : null), headers: new Headers() };
  });
  (globalThis as any).fetch = fn;
  return {
    calls,
    /** add routes later (they win over earlier ones) */
    on: (...r: Route[]) => table.unshift(...r),
    /** the requests matching method + url part */
    sent: (method: string, url: string | RegExp) => calls.filter(c => c.method === method && (typeof url === 'string' ? c.url.includes(url) : url.test(c.url))),
  };
}

/** GitHub git-data routes that make everestoManage.commit() succeed on <repo> (new commit sha c1234567…). */
export const ghCommitRoutes = (repo: string) => {
  const R = `https://api.github.com/repos/Everesto-Inc/${repo}/git`;
  return [
    { method: 'GET', url: `${R}/ref/heads/`, body: { object: { sha: 'head1' } } },
    { method: 'GET', url: `${R}/commits/head1`, body: { tree: { sha: 'tree0' } } },
    { method: 'POST', url: `${R}/trees`, body: { sha: 'tree1' } },
    { method: 'POST', url: `${R}/commits`, body: { sha: 'c1234567890' } },
    { method: 'PATCH', url: `${R}/refs/heads/`, body: {} },
  ];
};

/** GitHub contents API answer for a file. */
export const ghFile = (text: string, sha = 'sha1') => ({ content: Buffer.from(text).toString('base64'), sha, encoding: 'base64' });

describe('fakeNet', () => {
  it('answers from the table, records requests, 404 for the rest', async () => {
    const net = fakeNet([{ method: 'POST', url: '/x', body: (r: Req) => ({ got: r.body.a }) }, { url: /\/once$/, once: true, body: 'hi' }]);
    const r = await fetch('https://h/x', { method: 'POST', body: JSON.stringify({ a: 1 }) });
    expect(await r.json()).toEqual({ got: 1 });
    expect(await (await fetch('https://h/once')).text()).toBe('hi');
    expect((await fetch('https://h/once')).status).toBe(404);
    expect(net.sent('POST', '/x')).toHaveLength(1);
  });
});
