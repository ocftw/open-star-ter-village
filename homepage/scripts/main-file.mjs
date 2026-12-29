import { realpathSync } from 'node:fs';

const entry = process.argv[1];
export const mainFile =
  entry && entry !== '-' ? realpathSync(entry) : undefined;
