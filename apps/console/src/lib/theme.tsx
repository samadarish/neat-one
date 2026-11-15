import { createContext, useContext, useEffect, type PropsWithChildren } from 'react';
import { useThemePreference } from '@kineticrouter/brand-ui';
import type { ThemeName } from '@kineticrouter/platform-config/theme';

const ThemeContext = createContext<{ theme: ThemeName; toggle(): void }>({ theme: 'dark', toggle: () => {} });
/** Page backgrounds, used only if the stylesheet value cannot be read. */
const BACKGROUND: Record<ThemeName, string> = { dark: '#000000', light: '#f1f3f5' };

/** Keeps the browser's own bar (the address bar on a phone) the colour of the page. */
export function syncThemeColor(theme: ThemeName): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) return;
  const background = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
  meta.content = background || BACKGROUND[theme];
}

export function ThemeProvider({ children }: PropsWithChildren) {
  const value = useThemePreference();
  useEffect(() => { syncThemeColor(value.theme); }, [value.theme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export const useTheme = () => useContext(ThemeContext);
