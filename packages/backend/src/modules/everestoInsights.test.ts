import { isEmail } from './everestoInsights';

// isEmail replaced /^[^\s@]+@[^\s@]+\.[^\s@]+$/ (SonarQube S5852: backtracking) — same answers.
describe('isEmail', () => {
  const former = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); // NOSONAR — reference implementation, test only
  it.each([
    'a@b.co', 'first.last@sub.example.org', 'a@b.', 'a@.b', 'a@b..c', 'a@.b.c', '@b.co', 'a@b', 'a b@c.d', 'a@b@c.d',
    'a@b.c ', '', 'a@b.c.', 'x@y.z', 'a@b\t.c',
  ])('%j', v => expect(isEmail(v)).toBe(former(v)));
});
