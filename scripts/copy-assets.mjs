// Copies non-TypeScript assets that the compiled code reads at runtime into dist/.
import { copyFileSync, mkdirSync } from 'node:fs';

mkdirSync(new URL('../dist/', import.meta.url), { recursive: true });
copyFileSync(new URL('../src/dashboard.html', import.meta.url), new URL('../dist/dashboard.html', import.meta.url));
