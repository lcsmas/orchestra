import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Resolve the Orchestra Unix socket path with this exact precedence:
 *   1. the ORCHESTRA_SOCK environment variable, if set;
 *   2. else the contents of the well-known pointer file at
 *      `~/.orchestra/sock`, whose body is the absolute socket path (trimmed);
 *   3. else throw — Orchestra does not appear to be running.
 */
export function getSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  // (1) Explicit override always wins.
  const fromEnv = env.ORCHESTRA_SOCK;
  if (fromEnv && fromEnv.trim()) {
    return fromEnv.trim();
  }
  // (2) Well-known pointer file: its *contents* are the socket path. Honor
  // ORCHESTRA_HOME so a dev terminal reaches the dev app — same override the
  // app's hooks-server applies when writing this file.
  const pointer = env.ORCHESTRA_HOME
    ? path.join(env.ORCHESTRA_HOME, 'sock')
    : path.join(os.homedir(), '.orchestra', 'sock');
  try {
    const contents = fs.readFileSync(pointer, 'utf8').trim();
    if (contents) return contents;
  } catch {
    /* missing pointer file falls through to the not-running error */
  }
  // (3) Neither source available.
  throw new Error('Orchestra does not appear to be running (no socket found)');
}

