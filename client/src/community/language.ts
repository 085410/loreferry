export type InterfaceLocale = 'en' | 'zh-CN';

function readLocale(): InterfaceLocale {
  if (typeof window === 'undefined') return 'zh-CN';
  try {
    const saved = window.localStorage.getItem('loreferry.language');
    if (saved === 'en' || saved === 'zh-CN') return saved;
  } catch { /* Browser privacy settings can disable storage. */ }
  return window.navigator.language.startsWith('zh') ? 'zh-CN' : 'en';
}

let current = readLocale();
export const interfaceLocale = () => current;

export function selectLocale(locale: InterfaceLocale) {
  current = locale;
  document.documentElement.lang = locale;
  try { localStorage.setItem('loreferry.language', locale); }
  catch { /* The choice remains active for the current session. */ }
}
