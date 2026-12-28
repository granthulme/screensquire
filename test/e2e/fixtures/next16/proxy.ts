// Does nothing. Turbopack looks for a `proxy` file in the parent folders too, and would take ScreenSquire's own src/proxy.js.
export function proxy() {}
export const config = { matcher: '/never' };
