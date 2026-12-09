export const THEME_COOKIE_NAME = "tokenizer_theme";
export const THEME_STORAGE_KEY = "darkmode";
export const THEME_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

export type ThemePreference = "light" | "dark";

export function resolveInitialTheme(cookieValue: string | null | undefined): ThemePreference {
  return cookieValue === "dark" ? "dark" : "light";
}

export function buildThemeCookieHeader(theme: ThemePreference): string {
  return `${THEME_COOKIE_NAME}=${theme}; path=/; max-age=${THEME_COOKIE_MAX_AGE}; SameSite=Lax`;
}

/**
 * Static first-paint theme bootstrap script.
 * Runs synchronously in <head> before paint to prevent light/dark FOUC even on
 * existing sessions that only have localStorage("darkmode") or prefers-color-scheme.
 */
export const THEME_BOOTSTRAP_SCRIPT = `(function(){try{var k="${THEME_STORAGE_KEY}",c="${THEME_COOKIE_NAME}",d=document.documentElement;var s=null;try{s=window.localStorage.getItem(k);}catch(e){}var ck=document.cookie.match(new RegExp("(?:^|; )"+c+"=(dark|light)"));var m=ck?ck[1]:null;var dark=s==="true"?true:s==="false"?false:(m==="dark"?true:m==="light"?false:Boolean(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches));d.classList.toggle("dark",dark);if((s==="true"||s==="false"||dark)&&m!==(dark?"dark":"light")){document.cookie=c+"="+(dark?"dark":"light")+"; path=/; max-age=${THEME_COOKIE_MAX_AGE}; SameSite=Lax";}}catch(e){}})();`;
