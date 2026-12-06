import { fakeNet } from '../testUtils/fakeNet';

describe('fakeNet', () => {
  it('answers from the table, records requests, 404 for the rest', async () => {
    const net = fakeNet([{ method: 'POST', url: '/x', body: (r: { body: any }) => ({ got: r.body.a }) }, { url: /\/once$/, once: true, body: 'hi' }]);
    const r = await fetch('https://h/x', { method: 'POST', body: JSON.stringify({ a: 1 }) });
    expect(await r.json()).toEqual({ got: 1 });
    expect(await (await fetch('https://h/once')).text()).toBe('hi');
    expect((await fetch('https://h/once')).status).toBe(404);
    expect(net.sent('POST', '/x')).toHaveLength(1);
  });
});
