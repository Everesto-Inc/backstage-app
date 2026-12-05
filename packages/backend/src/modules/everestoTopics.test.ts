import { repoOf, wantedTopics } from './everestoTopics';

describe('wantedTopics', () => {
  it('turns catalog tags into valid GitHub topics: lowercase, a-z 0-9 -, sorted, unique', () => {
    expect(wantedTopics(['Platform', 'gitops', 'developer portal', 'gitops', ' Argo_CD '])).toEqual(['argo-cd', 'developer-portal', 'gitops', 'platform']);
  });
  it('drops empty / too long ones, keeps at most 20, tolerates no tags', () => {
    expect(wantedTopics(['--', 'x'.repeat(51), 'ok'])).toEqual(['ok']);
    expect(wantedTopics(Array.from({ length: 25 }, (_, i) => `t${String(i).padStart(2, '0')}`))).toHaveLength(20);
    expect(wantedTopics(undefined)).toEqual([]);
  });
});

describe('repoOf', () => {
  it('only repos of our organisation', () => {
    expect(repoOf({ metadata: { annotations: { 'github.com/project-slug': 'Everesto-Inc/loop' } } })).toBe('loop');
    expect(repoOf({ metadata: { annotations: { 'github.com/project-slug': 'someone/else' } } })).toBeUndefined();
    expect(repoOf({ metadata: {} })).toBeUndefined();
  });
});
