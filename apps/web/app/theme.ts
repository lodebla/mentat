/**
 * The cookie that keeps the chosen theme. It lives in a module of its own, not in the client component that writes it: the server layout
 * reads it too, and a value imported from a client module reaches the server as a reference, not as this string.
 */
export const THEME_COOKIE = 'mentat-theme';
