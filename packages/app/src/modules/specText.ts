/** A catalog spec field as text: strings / numbers / booleans as they are, anything else (objects, missing) as ''. */
export const specText = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';

/** The parts joined when `cond` holds, else '' — conditional bits of a message without nested template literals. */
export const when = (cond: unknown, ...parts: Array<string | number | null | undefined>): string => (cond ? parts.join('') : '');
