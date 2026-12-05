import { commentTags, missingRequired, parseEnvExample } from './everestoEnvTemplate';

describe('parseEnvExample', () => {
  const text = [
    '# Local secrets file is .env (gitignored).',
    '',
    'DATABASE_URL=                    # mysql://user:pass@host:3306/db',
    'SENTRY_DSN=                      # optional — error reporting',
    'LOG_LEVEL=info                   # Optional: debug | info',
    'export API_TOKEN="ab#c"          # quoted value keeps its #',
    'URL_WITH_HASH=https://x/#frag    # a # without a space before it is part of the value',
    'lowercase=1',
    'not a variable',
    'DATABASE_URL=                    # required (redefined: last wins)',
  ].join('\n');
  const { vars, ignored } = parseEnvExample(text);
  const by = Object.fromEntries(vars.map(v => [v.name, v]));

  it('reads names in order, last definition wins', () => {
    expect(vars.map(v => v.name)).toEqual(['SENTRY_DSN', 'LOG_LEVEL', 'API_TOKEN', 'URL_WITH_HASH', 'DATABASE_URL']);
    expect(by.DATABASE_URL.hint).toBe('required (redefined: last wins)');
  });

  it('required unless the comment says optional (any case)', () => {
    expect(by.DATABASE_URL.required).toBe(true);
    expect(by.SENTRY_DSN.required).toBe(false);
    expect(by.LOG_LEVEL.required).toBe(false);
  });

  it('keeps example values and hints, handles quotes, export and # in values', () => {
    expect(by.LOG_LEVEL.example).toBe('info');
    expect(by.API_TOKEN).toEqual({ name: 'API_TOKEN', kind: 'secret', required: true, hint: 'quoted value keeps its #', example: 'ab#c' });
    expect(by.URL_WITH_HASH.example).toBe('https://x/#frag');
    expect(by.SENTRY_DSN.example).toBeUndefined();
  });

  it('reports lines that are not variables', () => {
    expect(ignored).toEqual(['lowercase=1', 'not a variable']);
  });
});

describe('comment tags: config / secret / optional', () => {
  const { vars } = parseEnvExample([
    'API_URL=https://agency-dev.everesto.live   # config — backend address',
    'LOG_LEVEL=info                             # config, optional — debug | info',
    'DATABASE_URL=                              # secret — mysql://…',
    'SENTRY_DSN=                                # Secret, Optional: error reporting',
    'API_KEY=                                   # key of the provider',
    'OLD_STYLE=                                 # optional — like before',
    'WEBHOOK=                                   # Slack webhook (optional)',
    'BARE=x',
  ].join('\n'));
  const by = Object.fromEntries(vars.map(v => [v.name, v]));

  it('config → Config, pre-filled with the value; the hint is the text after the tags', () => {
    expect(by.API_URL).toEqual({ name: 'API_URL', kind: 'config', required: true, hint: 'backend address', example: 'https://agency-dev.everesto.live' });
    expect(by.LOG_LEVEL).toMatchObject({ kind: 'config', required: false, hint: 'debug | info', example: 'info' });
  });

  it('secret (or no tag) → Secrets; optional anywhere keeps working', () => {
    expect(by.DATABASE_URL).toMatchObject({ kind: 'secret', required: true, hint: 'mysql://…' });
    expect(by.SENTRY_DSN).toMatchObject({ kind: 'secret', required: false, hint: 'error reporting' });
    expect(by.API_KEY).toMatchObject({ kind: 'secret', required: true, hint: 'key of the provider' });
    expect(by.OLD_STYLE).toMatchObject({ kind: 'secret', required: false, hint: 'like before' });
    expect(by.WEBHOOK).toMatchObject({ kind: 'secret', required: false, hint: 'Slack webhook (optional)' });
    expect(by.BARE).toEqual({ name: 'BARE', kind: 'secret', required: true, example: 'x' });
  });

  it('tags only count at the start of the comment', () => {
    expect([...commentTags('the config file path').tags]).toEqual([]);
    expect(commentTags('configuration of X').tags.size).toBe(0); // a word starting with "config" is not the tag
    expect([...commentTags('config,optional').tags]).toEqual(['config', 'optional']);
    expect(commentTags('config').hint).toBe('');
  });
});

describe('missingRequired', () => {
  const vars = [
    { name: 'DATABASE_URL', required: true },
    { name: 'REDIS_URL', required: true },
    { name: 'SENTRY_DSN', required: false },
  ];

  it('lists required variables without a value', () => {
    expect(missingRequired(vars, [{ name: 'DATABASE_URL', value: '  ' }])).toEqual(['DATABASE_URL', 'REDIS_URL']);
    expect(missingRequired(vars, [{ name: 'DATABASE_URL', value: 'x' }, { name: 'REDIS_URL', value: 'y' }])).toEqual([]);
  });

  it('exempts what the Redis switch provides', () => {
    expect(missingRequired(vars, [{ name: 'DATABASE_URL', value: 'x' }], ['REDIS_URL', 'REDIS_KEY_PREFIX'])).toEqual([]);
  });
});

// The parser was regex-based (SonarQube S5852: backtracking). The string version must give the same answers.
describe('parseEnvExample — same results as the former regexes', () => {
  const oldTags = (comment: string) => {
    const m = comment.match(/^(?:(config|secret|optional)\b[\s,]*)+/i); // NOSONAR — reference implementation, test only
    if (!m) return { tags: [] as string[], hint: comment };
    const tags = [...new Set((m[0].match(/config|secret|optional/gi) ?? []).map(t => t.toLowerCase()))];
    return { tags, hint: comment.slice(m[0].length).replace(/^[\s—–:\-,]+/, '').trim() };
  };
  const oldLine = (line: string) => {
    const m = line.match(/^(?:export\s+)?([^=\s]+)\s*=(.*)$/); // NOSONAR — reference implementation, test only
    if (!m) return undefined;
    let value = m[2].trim();
    let comment = '';
    const quoted = value.match(/^(["'])(.*?)\1\s*(?:#\s*(.*))?$/); // NOSONAR — reference implementation, test only
    if (quoted) {
      value = quoted[2];
      comment = quoted[3] ?? '';
    } else {
      const hash = value.search(/(^|\s)#/);
      if (hash >= 0) {
        comment = value.slice(hash).replace(/^\s*#\s*/, '');
        value = value.slice(0, hash).trim();
      }
    }
    return { name: m[1], value, comment: comment.trim() };
  };

  const lines = [
    'A=1', 'A = 1', 'export A=1', 'export   A=1', 'exportA=1', 'A=', 'A', '=1', 'A B=1',
    'A=x # config', 'A=x#notacomment', 'A=#onlycomment', 'A= # secret, optional — hint', 'A=a b c   # config: hi',
    'A="quoted"', 'A="quo # ted"', 'A="a" # config', "A='a'#x", 'A="a"b" # c', 'A="unterminated # c', 'A="a" junk',
    "A='it''s'", 'A=""', 'A="" # optional', 'A=x\t# tab comment', 'A=x  #  spaced  ', 'A="x"   ', 'A==2', 'A=b=c # d',
  ];
  const expected = (line: string) => {
    const want = oldLine(line);
    if (!want || !/^[A-Z][A-Z0-9_]{0,63}$/.test(want.name)) return [];
    const tags = oldTags(want.comment);
    return [{ example: want.value, kind: tags.tags.includes('config') ? 'config' : 'secret', hint: tags.hint }];
  };
  it.each(lines)('%s', line => {
    const got = parseEnvExample(line).vars.map(v => ({ example: v.example ?? '', kind: v.kind, hint: v.hint ?? '' }));
    expect(got).toEqual(expected(line));
  });

  const comments = ['config', 'CONFIG', 'config, optional — hint', 'secret,optional: x', 'configs', 'config_x',
    'optional optional', '  config', 'hint only', '', 'config — ', 'secret, , optional,, -- note', 'configuration'];
  it.each(comments)('tags of %j', c => {
    const want = oldTags(c);
    const got = commentTags(c);
    expect([...got.tags].sort()).toEqual([...want.tags].sort());
    expect(got.hint).toBe(want.hint);
  });
});
