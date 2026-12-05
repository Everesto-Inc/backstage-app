/** A catalog spec field as text: strings / numbers / booleans as they are, anything else (objects, missing) as ''. */
export const specText = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
