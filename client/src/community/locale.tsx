import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { Languages } from 'lucide-react';
import { RequestError } from '../api';

import { interfaceLocale, selectLocale, type InterfaceLocale as Locale } from './language';
const Context = createContext({
  locale: 'en' as Locale,
  switchLanguage: () => {},
});
export function LanguageProvider({ children }: { children: ReactNode }) {
  const [locale, set] = useState<Locale>(interfaceLocale);
  useEffect(() => { selectLocale(locale); }, [locale]);
  const switchLanguage = () => {
    const next = locale === 'en' ? 'zh-CN' : 'en';
    selectLocale(next);
    set(next);
  };
  return (
    <Context.Provider
      value={{
        locale,
        switchLanguage,
      }}
    >
      {children}
    </Context.Provider>
  );
}
export function useLanguage() {
  const { locale } = useContext(Context);
  return (en: string, zh: string) => (locale === 'en' ? en : zh);
}
export function LanguageButton() {
  const { locale, switchLanguage } = useContext(Context);
  return (
    <button type="button" className="lf-quiet" onClick={switchLanguage}>
      <Languages size={16} />
      {locale === 'en' ? '简体中文' : 'English'}
    </button>
  );
}
export function formatError(error: unknown, t: ReturnType<typeof useLanguage>) {
  if (error instanceof RequestError) return error.message;
  return t('The connection was interrupted. Try again.', '连接中断，请重试。');
}
