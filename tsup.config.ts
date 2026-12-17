import { node } from '@inixiative/config/tsup';

export default node({
  entry: ['src/index.ts'],
  minify: true,
  treeshake: true,
  platform: 'node',
});
