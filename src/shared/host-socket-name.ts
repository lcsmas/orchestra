// The host's socket NAME is a function of its ORCHESTRA_HOME alone (stable across restarts, #hooks-server): `orchestra-<sha256(home)[0:12]>.sock`, a named pipe `orchestra-<hash>` on Windows.
// ONE definition: the host binds it (main/hooks-server.ts) and the CLI's live-host guard (host-socket-guard.ts) reads it back.
import crypto from 'node:crypto';

export const homeHash = (home: string): string => crypto.createHash('sha256').update(home).digest('hex').slice(0, 12);

export function hostSocketName(home: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? `orchestra-${homeHash(home)}` : `orchestra-${homeHash(home)}.sock`;
}

/** The home hash a socket path is named for, or null when the path is not the host's `orchestra-<12 hex>[.sock]` form (a rig's own fake host, a keeper socket…). */
export function homeHashOfSocket(sockPath: string): string | null {
  const m = /(?:^|[\\/])orchestra-([0-9a-f]{12})(?:\.sock)?$/.exec(sockPath.trim());
  return m ? m[1] : null;
}
