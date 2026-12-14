// Themes share semantic status colours, independent of each theme's accent.
const light = {
  success: '#236842', danger: '#aa392e', warning: '#815200', info: '#285daa', violet: '#7944a1',
  backdrop: '#13201e59', shadow: '#152c2526', 'terminal-bg': '#17221f', 'terminal-fg': '#dcece5',
};
const dark: typeof light = {
  success: '#80dfa7', danger: '#ff9d94', warning: '#f6c573', info: '#94c0ff', violet: '#d1aafa',
  backdrop: '#02050899', shadow: '#00000066', 'terminal-bg': '#0d1216', 'terminal-fg': '#e0e8ea',
};

type Theme = {
  id: string;
  name: string;
  scheme: 'light' | 'dark';
  colors: typeof light & Record<'canvas' | 'sidebar' | 'panel' | 'surface' | 'line' |
    'text' | 'body' | 'muted' | 'accent' | 'on-accent', string>;
};

export const themes = [
  {
    id: 'pine', name: '青松', scheme: 'light',
    colors: { ...light, canvas: '#fbfcfc', sidebar: '#eef2f1', panel: '#f5f8f7', surface: '#ffffff',
      line: '#d9e2df', text: '#1d2c28', body: '#42544e', muted: '#5d6d67', accent: '#22664f', 'on-accent': '#ffffff' },
  },
  {
    id: 'sand', name: '暖砂', scheme: 'light',
    colors: { ...light, canvas: '#fcf8f0', sidebar: '#f2eadd', panel: '#f8f2e7', surface: '#fffdf8',
      line: '#e2d7c5', text: '#332a20', body: '#564938', muted: '#71604e', accent: '#994619', 'on-accent': '#ffffff',
      'terminal-bg': '#251f1b', 'terminal-fg': '#f4e6d2' },
  },
  {
    id: 'ink', name: '墨夜', scheme: 'dark',
    colors: { ...dark, canvas: '#171c20', sidebar: '#111619', panel: '#1c2226', surface: '#242c31',
      line: '#374247', text: '#edf4f2', body: '#c5d2cf', muted: '#a1b2af', accent: '#7cdbba', 'on-accent': '#102f27' },
  },
  {
    id: 'indigo', name: '靛蓝', scheme: 'dark',
    colors: { ...dark, canvas: '#181b30', sidebar: '#121527', panel: '#1d2139', surface: '#262b47',
      line: '#3d4260', text: '#f0f1ff', body: '#cdd1ec', muted: '#acb2d0', accent: '#b5adff', 'on-accent': '#221c45',
      'terminal-bg': '#0e1020', 'terminal-fg': '#e2e5ff' },
  },
] as const satisfies readonly Theme[];

export type ThemePreference = 'system' | typeof themes[number]['id'];

export function themePreference(value: string | null): ThemePreference {
  return themes.find(theme => theme.id === value)?.id ?? 'system';
}

export function resolveTheme(preference: ThemePreference, darkMode: boolean) {
  const id = preference === 'system' ? (darkMode ? 'ink' : 'pine') : preference;
  return themes.find(theme => theme.id === id)!;
}
