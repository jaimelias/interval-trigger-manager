import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
const __dirname = dirname(fileURLToPath(import.meta.url));

const entry = './IntervalTriggerManager.js';
const output = {
  filename: 'IntervalTriggerManager.min.js',
  path: resolve(__dirname, './dist'),
  library: {name: 'IntervalTriggerManager', type: 'var', export: 'default'},
  chunkFormat: false,
  chunkLoading: false
};

export default {
  entry,
  output,
  mode: 'production',
  target: 'web'
}