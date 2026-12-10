import type { UiNotification } from './platform/index.ts';

// #842 (B2b, spec #448): the app tells the daemon its focus and receives its notifications. Electron-free on purpose:
// the daemon has no window, so « seen » is whatever the ATTACHED CLIENT last said — `setFocus` (window focused) +
// `setActiveWorkspace` (open workspace). With no client attached nothing is ever seen and a notification is QUEUED
// (bounded, ordered), replayed once on attach. Contract c7; map: docs/codebase-map/hostd.md.

/** Push channel host → client: one notification (`HostdNotifyPush`). */
export const HOSTD_NOTIFY_CHANNEL = 'hostd:notify';
/** Push channel host → client, sent right after an attach's replay: « tell me your focus now » (a fresh daemon knows none). */
export const HOSTD_FOCUS_SYNC_CHANNEL = 'hostd:focus-sync';
/** The renderer-facing push a notification click ends in (unchanged channel: the renderer already selects the workspace on it). */
export const WORKSPACE_FOCUS_CHANNEL = 'workspace:focus';
/** Notifications kept for a client that is not there. The OLDEST is dropped past it (a human back after a long absence needs the latest, not 10 000 toasts). */
export const NOTIFY_QUEUE_BOUND = 50;

/** What the daemon pushes to the client for one notification. `epoch`+`id` identify it for the client's dedupe. */
export interface HostdNotifyPush {
  epoch: string;
  id: number;
  n: UiNotification;
}

export interface HostdFocusDeps {
  /** Push to the attached client (the daemon fans `platform.broadcast` to it). */
  push: (channel: string, ...args: unknown[]) => void;
  /** Run once per focus GAIN (the repo sync of index.ts' window `focus` handler). */
  onFocusGained?: () => void;
  /** Mirror the open workspace to the host's own readers (hibernation `setActiveWorkspace`). */
  onActiveWorkspace?: (id: string | null) => void;
}

export interface HostdFocus {
  attachClient(): () => void;
  detachClient(): void;
  /** The client's listeners are bound: replay the queue (once, oldest first) and push live from now on. */
  clientReady(): void;
  setFocus(focused: boolean): void;
  setActiveWorkspace(id: string | null): void;
  enqueueNotification(n: UiNotification): void;
  /** A click on a notification the client showed: focus its workspace — the push the renderer already listens to. */
  notificationClick(wsId: string): void;
  isAttached(): boolean;
  /** The attached client's window has focus. False with no client. */
  isFocused(): boolean;
  /** The attached client has the window focused ON this workspace. False with no client. */
  isSeen(wsId: string): boolean;
  queued(): readonly UiNotification[];
  dropped(): number;
}

export function createHostdFocus(deps: HostdFocusDeps, epoch = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`): HostdFocus {
  let attached = false;
  let ready = false; // the attached client said its push listeners are bound: until then a notification is queued (a push before its listener would be lost)
  let focused = false;
  let active: string | null = null;
  let seq = 0;
  let droppedCount = 0;
  let queue: HostdNotifyPush[] = [];
  const stamp = (n: UiNotification): HostdNotifyPush => ({ epoch, id: ++seq, n });
  /** Also mirrors to hibernation's reader (`getActiveWorkspaceId`, what activity.ts' « seen » reads). */
  const forgetActive = (): void => {
    if (active === null) return;
    active = null;
    deps.onActiveWorkspace?.(null);
  };
  const send = (p: HostdNotifyPush): void => deps.push(HOSTD_NOTIFY_CHANNEL, p);

  const self: HostdFocus = {
    attachClient() {
      attached = true;
      ready = false;
      focused = false; // a client's focus + open workspace are only what IT said since it attached
      forgetActive();
      deps.push(HOSTD_FOCUS_SYNC_CHANNEL); // « say your focus + that you are listening »: a binding that outlived a reconnect answers it; a first attach binds after the ack and calls on its own
      return () => self.detachClient();
    },
    clientReady() {
      if (!attached || ready) return;
      ready = true;
      // Replay once, oldest first; the queue is emptied BEFORE sending so a push that re-enters cannot show one twice.
      const replay = queue;
      queue = [];
      for (const p of replay) send(p);
    },
    detachClient() {
      attached = false;
      ready = false;
      focused = false;
      forgetActive(); // the next client says its own; a left client's workspace must not mute another's
    },
    setFocus(next) {
      if (!attached) return; // a late call of a client that already left says nothing about anyone
      const gained = next && !focused;
      focused = next;
      if (gained) deps.onFocusGained?.(); // once per GAIN: a repeated `true` is not a new focus
    },
    setActiveWorkspace(id) {
      active = id;
      deps.onActiveWorkspace?.(id);
    },
    enqueueNotification(n) {
      const p = stamp(n);
      if (attached && ready) return send(p);
      queue.push(p);
      while (queue.length > NOTIFY_QUEUE_BOUND) {
        queue.shift();
        droppedCount++;
      }
    },
    notificationClick(wsId) {
      if (attached) deps.push(WORKSPACE_FOCUS_CHANNEL, wsId);
    },
    isAttached: () => attached,
    isFocused: () => attached && focused,
    isSeen: (wsId) => attached && focused && active === wsId,
    queued: () => queue.map((p) => p.n),
    dropped: () => droppedCount,
  };
  return self;
}

// ── The daemon's singleton, wired at its entry (`configureHostdFocus`) ────────────────────────────────────────
let deps: HostdFocusDeps = { push: () => {} };
const singleton = createHostdFocus({
  push: (c, ...a) => deps.push(c, ...a),
  onFocusGained: () => deps.onFocusGained?.(),
  onActiveWorkspace: (id) => deps.onActiveWorkspace?.(id),
});

/** Wire the singleton's outputs once at boot (push = `platform.broadcast`, onFocusGained = `syncAllRepos`, onActiveWorkspace = hibernation's). */
export function configureHostdFocus(d: HostdFocusDeps): void {
  deps = d;
}

/** Client → host: the attached window gained / lost focus. */
export const setFocus = (focused: boolean): void => singleton.setFocus(focused);
/** Client → host: the workspace the attached window has open (null = none). */
export const setActiveWorkspace = (id: string | null): void => singleton.setActiveWorkspace(id);
/** Host-side producers (via the daemon platform's `notify`): push to the client, or queue while none is attached. */
export const enqueueNotification = (n: UiNotification): void => singleton.enqueueNotification(n);
/** Client → host: a notification was clicked. */
export const notificationClick = (wsId: string): void => singleton.notificationClick(wsId);
/** Client → host: its push listeners are bound — replay the queued notifications. */
export const notificationsReady = (): void => singleton.clientReady();
/** Called by the daemon's attach server when its (single) client connects / leaves. */
export const attachFocusClient = (): (() => void) => singleton.attachClient();
export const detachFocusClient = (): void => singleton.detachClient();
/** Introspection (bus-status, tests): the notifications waiting for a client, and how many the bound dropped. */
export const queuedNotifications = (): readonly UiNotification[] => singleton.queued();
export const droppedNotifications = (): number => singleton.dropped();

/** The platform-seam members a windowless daemon backs with this module (`isFocused`, `notify`) — spread into its platform. */
export const hostdFocusPlatform = {
  isFocused: (): boolean => singleton.isFocused(),
  notify: (n: UiNotification): void => singleton.enqueueNotification(n),
};

/** The attach server's attach / detach seams, plus this module's: the (single) client's attach opens its focus state, its detach closes it. The attach is deferred one microtask:
 *  the server writes the hello ack right after `onAttach`, and the client must see the ack before the focus-sync push. */
export function withFocusSeams<S extends { onAttach: (write: (frame: unknown) => void) => void; onDetach: () => void }>(seams: S): S {
  return {
    ...seams,
    onAttach: (write) => {
      seams.onAttach(write);
      queueMicrotask(() => attachFocusClient());
    },
    onDetach: () => {
      seams.onDetach();
      detachFocusClient();
    },
  };
}

/** The daemon methods this module owns: merge into the daemon's handler table next to the api-handlers' host methods. */
export const HOSTD_FOCUS_METHODS = { setFocus, setActiveWorkspace, notificationClick, notificationsReady } as const;

/** `setFocus` / `notificationClick` as attach-server methods (`(event, ...args)`): they are no OrchestraAPI member, so the captured ipc table never carries them. `setActiveWorkspace` already is one. */
export function focusHostMethods(): [string, (event: unknown, ...args: any[]) => unknown][] {
  return [
    ['setFocus', (_e, focused) => setFocus(focused === true)],
    ['notificationClick', (_e, wsId) => (typeof wsId === 'string' ? notificationClick(wsId) : undefined)],
    ['notificationsReady', () => notificationsReady()],
  ];
}

// ── Client side (the app attached to the daemon) ──────────────────────────────────────────────────────────────
/** Dedupes the daemon's pushes by `epoch:id`: a notification replayed after a reconnect that already showed it is not shown twice. */
export function createNotifyReceiver(show: (n: UiNotification) => void, keep = 256): (p: HostdNotifyPush) => boolean {
  const shown = new Set<string>();
  return (p) => {
    const key = `${p.epoch}:${p.id}`;
    if (shown.has(key)) return false;
    shown.add(key);
    if (shown.size > keep) shown.delete(shown.values().next().value as string);
    show(p.n);
    return true;
  };
}

/** The slice of #457's `HostdClient` this module needs. */
export interface FocusClientPort {
  call(method: string, args: unknown[]): Promise<unknown>;
  onPush(h: (channel: string, args: unknown[]) => void): unknown;
  /** The link state (HostdClient.onLink): a call made before `attached` is refused, so a RE-attach is answered from here, not from the push that races it. */
  onLink?(cb: (s: { state: string }) => void): unknown;
}
/** The slice of the Electron window / Notification it needs (faked in tests). */
export interface FocusWindowPort {
  isFocused(): boolean;
  /** `focus` / `blur` / `closed` */
  on(ev: 'focus' | 'blur', h: () => void): void;
  reveal(): void;
}

/** Wire the app's side: report the window's focus + open workspace, show the daemon's notifications, send a click back through the daemon.
 *  Returns `resync` and `noteActive` — the app's forwarder of the renderer's `setActiveWorkspace` calls must call `noteActive(id)`, so a re-attach re-sends it. */
export function bindHostdFocusClient(
  client: FocusClientPort,
  win: FocusWindowPort,
  showToast: (n: UiNotification, onClick: () => void) => void,
): { resync: () => void; noteActive: (id: string | null) => void } {
  let lastActive: string | null | undefined;
  const report = (): void => {
    void client.call('setFocus', [win.isFocused()]).catch(() => {});
    if (lastActive !== undefined) void client.call('setActiveWorkspace', [lastActive]).catch(() => {});
    void client.call('notificationsReady', []).catch(() => {}); // after the two above: the replay lands on a client whose focus the daemon already knows
  };
  win.on('focus', report);
  win.on('blur', report);
  const receive = createNotifyReceiver((n) =>
    showToast(n, () => {
      win.reveal();
      void client.call('notificationClick', [n.wsId]).catch(() => {});
    }),
  );
  client.onPush((channel, args) => {
    if (channel === HOSTD_NOTIFY_CHANNEL) receive(args[0] as HostdNotifyPush);
    else if (channel === HOSTD_FOCUS_SYNC_CHANNEL) setTimeout(report, 0); // the push rides right behind the ack, before the link reads `attached`: a macrotask later the call is accepted
  });
  client.onLink?.((s) => {
    if (s.state === 'attached') report();
  });
  report();
  return { resync: report, noteActive: (id) => void (lastActive = id) };
}
