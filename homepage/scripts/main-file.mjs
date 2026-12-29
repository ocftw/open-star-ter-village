import { existsSync, realpathSync } from 'node:fs';

export const isMain = (meta) => {
  if (meta.main !== undefined) return meta.main;

  // Node 24.0–24.1 lack import.meta.main. Either path can contain symlinks.
  const entry = process.argv[1];
  if (!entry || entry === '-' || !existsSync(entry)) return false;
  return realpathSync(entry) === realpathSync(meta.filename);
};
