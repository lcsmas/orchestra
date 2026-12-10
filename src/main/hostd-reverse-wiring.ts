// #457 × #843 — binds #843's reverse-call module (hostd-reverse-call.ts: the daemon asks the ONE attached app something only the app can answer) to the attach transport's seams.
// Daemon: the attached socket's writer becomes the link (`attachClientLink`), every client frame that is not a `req` goes to `deliver` (a `{rp}` reply is consumed), the socket close calls `detach`.
// App: any daemon frame the client does not know (`{rq,method,payload}`) is answered by `answerHostRequest` through the handlers #843's browser-cdp-host fills in (`bindHostRequestHandlers`); none bound = an error reply, never silence.
import { answerHostRequest, attachClientLink, type ClientLinkHandle, type ClientRequestFrame, type HostRequestHandlers } from './hostd-reverse-call.ts';

/** The daemon side: pass these three to `createAttachServer`. */
export function reverseServerSeams(): {
  onAttach: (write: (frame: unknown) => void) => void;
  onClientFrame: (frame: unknown, write: (frame: unknown) => void) => void;
  onDetach: () => void;
} {
  let handle: ClientLinkHandle | null = null;
  return {
    onAttach: (write) => {
      handle = attachClientLink((f: ClientRequestFrame) => write(f));
    },
    onClientFrame: (frame) => {
      handle?.deliver(frame);
    },
    onDetach: () => {
      handle?.detach();
      handle = null;
    },
  };
}

let hostRequestHandlers: HostRequestHandlers = {};
/** #843's browser-cdp-host calls this once with `browserHostRequestHandlers`. */
export function bindHostRequestHandlers(h: HostRequestHandlers): void {
  hostRequestHandlers = h;
}

/** The app side: the client's `onUnknownFrame`. */
export function reverseClientSeam(): (frame: unknown, write: (frame: unknown) => void) => void {
  return (frame, write) => void answerHostRequest(frame, hostRequestHandlers, write);
}
