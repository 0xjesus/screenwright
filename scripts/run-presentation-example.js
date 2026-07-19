// Run a presentation storyboard directly (no MCP).
//   node scripts/run-presentation-example.js [path/to/presentation.json]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { recordPresentationDemo } from '../src/presentation.js';

const file = process.argv[2] || fileURLToPath(new URL('../examples/presentation-demo.json', import.meta.url));
const opts = JSON.parse(readFileSync(file, 'utf8'));

console.log(`Recording presentation from ${file} ...`);
const result = await recordPresentationDemo(opts);
console.log('Done:', result);
