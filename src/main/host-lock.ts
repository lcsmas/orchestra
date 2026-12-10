// STAND-IN for #455 (interface v1: `acquireClientLock`) — replaced by #455's file at CONNECT (take THEIRS on conflict).
import { app } from 'electron';

/** The app-side client lock: false = another app instance holds it (the caller exits and focuses the first). */
export function acquireClientLock(): boolean {
  return app.requestSingleInstanceLock();
}
