import { isEmail, memberNotice, memberRequest, refusal, validMemberRequest } from './everestoInsights';

// isEmail replaced /^[^\s@]+@[^\s@]+\.[^\s@]+$/ (SonarQube S5852: backtracking) — same answers.
describe('isEmail', () => {
  const former = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v); // NOSONAR — reference implementation, test only
  it.each([
    'a@b.co', 'first.last@sub.example.org', 'a@b.', 'a@.b', 'a@b..c', 'a@.b.c', '@b.co', 'a@b', 'a b@c.d', 'a@b@c.d',
    'a@b.c ', '', 'a@b.c.', 'x@y.z', 'a@b\t.c',
  ])('%j', v => expect(isEmail(v)).toBe(former(v)));
});

describe('member change helpers', () => {
  it('reads roles (add: several, remove: one) and the GitHub login', () => {
    expect(memberRequest({ roles: ['developers', 'developers', 'viewers'], username: ' @Dev1 ' }, false)).toEqual({ roles: ['developers', 'viewers'], login: 'Dev1' });
    expect(memberRequest({ roles: ['developers'], role: 'viewers', username: 'x' }, true)).toEqual({ roles: ['viewers'], login: 'x' });
    expect(memberRequest({}, false)).toEqual({ roles: [undefined], login: '' });
  });
  it('validates space, roles and login', () => {
    expect(validMemberRequest('orchid', ['developers'], 'dev-1')).toBe(true);
    expect(validMemberRequest('Orchid', ['developers'], 'dev')).toBe(false);
    expect(validMemberRequest('orchid', ['owner' as any], 'dev')).toBe(false);
    expect(validMemberRequest('orchid', [], 'dev')).toBe(false);
    expect(validMemberRequest('orchid', ['viewers'], 'bad login')).toBe(false);
  });
  it('explains a refusal', () => {
    expect(refusal(['managers'], ['developers', 'viewers'], 'orchid', false)).toBe('you can give only developers, viewers in orchid — managers needs the owner');
    expect(refusal(['maintainers'], ['viewers'], 'orchid', true)).toBe('you can take only viewers in orchid — maintainers needs a manager or the owner');
    expect(refusal(['viewers'], [], 'orchid', false)).toBe('only maintainers, managers or the owner can change members of orchid');
  });
  it('notifies the member', () => {
    expect(memberNotice(true, ['viewers'], 'Orchid', 'orchid', 'jacer7').title).toBe('Your viewers role in Orchid was removed');
    expect(memberNotice(false, ['developers', 'viewers'], 'Orchid', 'orchid', 'jacer7')).toEqual({
      title: 'You were added to Orchid', description: "As developers + viewers, by jacer7. Start with the space's Startup Guide.", link: '/catalog/default/system/orchid/startup-guide' });
  });
});
