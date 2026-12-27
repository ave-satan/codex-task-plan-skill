import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function codexHome() {
  if (process.env.CODEX_HOME?.trim()) return process.env.CODEX_HOME;

  // <profile>/plugins/cache/<marketplace>/task-plan/<version>/profile.mjs
  const version = dirname(fileURLToPath(import.meta.url));
  const plugin = dirname(version);
  const marketplace = dirname(plugin);
  const cache = dirname(marketplace);
  const plugins = dirname(cache);
  if (basename(plugin) === 'task-plan' && basename(cache) === 'cache' && basename(plugins) === 'plugins') {
    return dirname(plugins);
  }
  return join(homedir(), '.codex');
}

export function sqliteHome() {
  return process.env.CODEX_SQLITE_HOME?.trim() ? process.env.CODEX_SQLITE_HOME : codexHome();
}
