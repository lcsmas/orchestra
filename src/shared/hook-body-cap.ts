// The per-route body cap of the hooks socket (src/main/hooks-server.ts). Pure, so a test reads the cap the server really applies.
/** Routes whose body is a prompt or an order text: a few KB is routine, up to 1 MiB. Every other route is a small JSON. */
const LARGE_ROUTES = new Set(['/spawn', '/message', '/handoff', '/fanoutAcceptance']);
export const LARGE_BODY_MAX = 1_048_576;
export const SMALL_BODY_MAX = 4096;
/** #774 — `/fanoutAcceptance` carries the loop's orders (ORDER_TEXT_MAX = 20 000 characters, more once JSON-escaped) and the plan ops: at 4096 bytes every CONNECT with its references got a 413 `payload too large`. */
export const hookBodyCap = (route: string): number => (LARGE_ROUTES.has(route) ? LARGE_BODY_MAX : SMALL_BODY_MAX);
