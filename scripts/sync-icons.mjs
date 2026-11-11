import { copyFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const root = dirname(require.resolve('lucide-static/package.json'));
const output = new URL('../web/icons/', import.meta.url);
await mkdir(output, { recursive: true });
const icons = ['table-2', 'file-plus-2', 'folder-open', 'undo-2', 'redo-2', 'search', 'replace', 'filter', 'settings-2', 'list-filter', 'plus', 'arrow-down-up', 'database', 'panel-right', 'chevron-right', 'chevron-down', 'arrow-up', 'arrow-down', 'square', 'scan', 'x'];
for (const icon of icons) await copyFile(join(root, 'icons', `${icon}.svg`), new URL(`${icon}.svg`, output));
await copyFile(join(root, 'LICENSE'), new URL('LICENSE', output));
