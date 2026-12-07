import { TOOLS, toolState } from './tools';

const semgrep = TOOLS.find(t => t.id === 'semgrep')!;
const withAnnotation = (value?: string) => ({
  apiVersion: 'backstage.io/v1alpha1', kind: 'Component',
  metadata: { name: 'app', annotations: value === undefined ? {} : { [semgrep.annotation]: value } },
});

describe('toolState — the icon follows the pipeline switch', () => {
  it('on → connected; off or absent → not there ([Add])', () => {
    expect(toolState(withAnnotation('on'), semgrep)).toEqual({ kind: 'connected', value: 'on' });
    expect(toolState(withAnnotation('off'), semgrep)).toEqual({ kind: 'missing' });
    expect(toolState(withAnnotation(), semgrep)).toEqual({ kind: 'missing' });
  });
});
