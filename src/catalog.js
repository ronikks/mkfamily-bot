import { readFileSync } from 'node:fs';
import { createCatalog } from './core.js';
const read = (p) => JSON.parse(readFileSync(new URL(`../data/${p}`, import.meta.url), 'utf8'));
export const catalog = createCatalog(read('menu_database.json'), read('hints.json'));
