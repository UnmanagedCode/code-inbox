import fs from 'node:fs';

// The shared wire spec (wire/spec.json): every limit, constant and frame/record schema a hub needs, read by every
// hub implementation. What only an endpoint uses stays in its own module. Frozen, so nothing can drift at runtime.

const deepFreeze = (v) => {
  if (v && typeof v === 'object') for (const x of Object.values(v)) deepFreeze(x);
  return Object.freeze(v);
};

export const WIRE = deepFreeze(JSON.parse(fs.readFileSync(new URL('../wire/spec.json', import.meta.url), 'utf8')));
