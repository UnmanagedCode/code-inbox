import type { hubFacts } from '../../scripts/hubFiles.mjs';

// What the build knows about the downloadable hubs (scripts/hubFiles.mjs → hubFacts, set by vite.config.ts).
declare const __HUB__: ReturnType<typeof hubFacts>;
export const HUB = __HUB__;
