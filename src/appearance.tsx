import React, { createContext, useContext, useEffect, useId, useLayoutEffect, useState } from 'react';
import { Check, Monitor, Palette } from 'lucide-react';
import { themes, resolveTheme, themePreference, type ThemePreference } from './themes';
import './appearance.css';

const storageKey = 'jalo.theme';
const system = window.matchMedia('(prefers-color-scheme: dark)');
const Appearance = createContext<{
  preference: ThemePreference;
  theme: ReturnType<typeof resolveTheme>;
  choose: (value: ThemePreference) => void;
  saveFailed: boolean;
} | null>(null);

export function AppearanceProvider({ children }: { children: React.ReactNode }) {
  const [preference, setPreference] = useState<ThemePreference>(() => {
    try { return themePreference(localStorage.getItem(storageKey)); } catch { return 'system'; }
  });
  const [saveFailed, setSaveFailed] = useState(false);
  const [darkMode, setDarkMode] = useState(system.matches);
  const theme = resolveTheme(preference, darkMode);

  useEffect(() => {
    const sync = () => setDarkMode(system.matches);
    system.addEventListener('change', sync);
    sync();
    return () => system.removeEventListener('change', sync);
  }, []);

  useLayoutEffect(() => {
    // Also covers portals, native controls, and the initial session loading view.
    const root = document.documentElement;
    root.dataset.theme = theme.id;
    root.style.colorScheme = theme.scheme;
    for (const [key, color] of Object.entries(theme.colors)) root.style.setProperty('--' + key, color);
  }, [theme]);

  function choose(value: ThemePreference) {
    setPreference(value);
    try { localStorage.setItem(storageKey, value); setSaveFailed(false); }
    catch { setSaveFailed(true); }
  }

  return <Appearance.Provider value={{ preference, theme, choose, saveFailed }}>{children}</Appearance.Provider>;
}

export function useTheme() {
  return useContext(Appearance)!.theme;
}

export function ThemePicker() {
  const { preference, theme, choose, saveFailed } = useContext(Appearance)!;
  const group = useId();
  return <section className="theme-picker" aria-label="外观主题">
    <div className="settings-section-heading"><span>外观主题</span>
      <small role="status">{saveFailed ? '无法保存，仅本次生效' : preference === 'system' ? '跟随系统 · ' + theme.name : '即时生效，自动保存'}</small>
    </div>
    <div className="theme-options" role="radiogroup" aria-label="选择主题">
      {[{ id: 'system' as const, name: '跟随系统' }, ...themes].map(option =>
        <label key={option.id} className="theme-choice">
          <input type="radio" name={group} value={option.id} checked={option.id === preference} onChange={() => choose(option.id)}/>
          {option.id === 'system' ? <span className="theme-system"><Monitor size={21}/></span> :
            <span className="theme-sample" aria-hidden="true" style={{ background: option.colors.canvas, color: option.colors.accent }}>
              <i style={{ background: option.colors.sidebar }}/><i style={{ background: option.colors.body }}/><i/>
            </span>}
          <span className="theme-name">{option.name}{preference === option.id && <Check size={13} strokeWidth={3}/>}</span>
        </label>)}
    </div>
  </section>;
}

export function ThemeMenu() {
  return <>
    <button type="button" className="theme-trigger" popoverTarget="theme-menu" title="切换外观主题"><Palette size={15}/>外观</button>
    <div popover="auto" id="theme-menu"><ThemePicker/></div>
  </>;
}
