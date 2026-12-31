import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliSuite } from './hubCliSuite.mjs';
import { PYTHON, PY_SKIP } from './hubImpls.mjs';

// The command line of both hubs from a checkout, the Node one (hub.js) and the Python one (python -m code_inbox_hub),
// held to the same suite (hubCliSuite.mjs). The Python half skips loudly when the Python hub is not installed (see
// hubImpls.mjs).

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
cliSuite({ name: 'node', cmd: process.execPath, args: [path.join(ROOT, 'hub.js')], usage: /usage: node hub\.js/, sigtermRace: true });
cliSuite({ name: 'py', cmd: PYTHON, args: ['-m', 'code_inbox_hub'], usage: /usage: python -m code_inbox_hub/, skip: PY_SKIP });
