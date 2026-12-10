import os from 'node:os';
import path from 'node:path';

/** Where the RUNNING APP keeps `store.json` — the app's own rule (src/main/index.ts:167): `$ORCHESTRA_HOME/userData/orchestra/` ONLY when
 *  ORCHESTRA_HOME is set, else Electron's default userData (`$XDG_CONFIG_HOME|~/.config` + `/orchestra`) + `/orchestra/`. NOT `~/.orchestra/userData`
 *  when unset — that is an abandoned, stale path in a default install (pre-review: the packaged app has no ORCHESTRA_HOME). */
export function appStoreFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.ORCHESTRA_HOME) return path.join(env.ORCHESTRA_HOME, 'userData', 'orchestra', 'store.json');
  const userData =
    platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'orchestra')
      : platform === 'win32'
        ? path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orchestra')
        : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orchestra');
  return path.join(userData, 'orchestra', 'store.json');
}
