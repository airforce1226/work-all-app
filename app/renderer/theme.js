// Terminal colour schemes (Windows Terminal's built-in ones and VS Code's Dark+). The chosen one is in
// the app settings (ui.termTheme); Campbell Powershell is the default.
'use strict';
const campbell16 = {
  black: '#0C0C0C', red: '#C50F1F', green: '#13A10E', yellow: '#C19C00', blue: '#0037DA', magenta: '#881798', cyan: '#3A96DD', white: '#CCCCCC',
  brightBlack: '#767676', brightRed: '#E74856', brightGreen: '#16C60C', brightYellow: '#F9F1A5', brightBlue: '#3B78FF',
  brightMagenta: '#B4009E', brightCyan: '#61D6D6', brightWhite: '#F2F2F2',
};
window.WA_THEMES = {
  'Campbell Powershell': { background: '#012456', foreground: '#CCCCCC', cursor: '#FFFFFF', ...campbell16 },
  Campbell: { background: '#0C0C0C', foreground: '#CCCCCC', cursor: '#FFFFFF', ...campbell16 },
  'One Half Dark': {
    background: '#282C34', foreground: '#DCDFE4', cursor: '#FFFFFF',
    black: '#282C34', red: '#E06C75', green: '#98C379', yellow: '#E5C07B', blue: '#61AFEF', magenta: '#C678DD', cyan: '#56B6C2', white: '#DCDFE4',
    brightBlack: '#5A6374', brightRed: '#E06C75', brightGreen: '#98C379', brightYellow: '#E5C07B', brightBlue: '#61AFEF',
    brightMagenta: '#C678DD', brightCyan: '#56B6C2', brightWhite: '#DCDFE4',
  },
  'Solarized Dark': {
    background: '#002B36', foreground: '#839496', cursor: '#FFFFFF',
    black: '#002B36', red: '#DC322F', green: '#859900', yellow: '#B58900', blue: '#268BD2', magenta: '#D33682', cyan: '#2AA198', white: '#EEE8D5',
    brightBlack: '#073642', brightRed: '#CB4B16', brightGreen: '#586E75', brightYellow: '#657B83', brightBlue: '#839496',
    brightMagenta: '#6C71C4', brightCyan: '#93A1A1', brightWhite: '#FDF6E3',
  },
  'Tango Dark': {
    background: '#000000', foreground: '#D3D7CF', cursor: '#FFFFFF',
    black: '#000000', red: '#CC0000', green: '#4E9A06', yellow: '#C4A000', blue: '#3465A4', magenta: '#75507B', cyan: '#06989A', white: '#D3D7CF',
    brightBlack: '#555753', brightRed: '#EF2929', brightGreen: '#8AE234', brightYellow: '#FCE94F', brightBlue: '#729FCF',
    brightMagenta: '#AD7FA8', brightCyan: '#34E2E2', brightWhite: '#EEEEEC',
  },
  'Dark+ (VS Code)': {
    background: '#1E1E1E', foreground: '#CCCCCC', cursor: '#FFFFFF',
    black: '#000000', red: '#CD3131', green: '#0DBC79', yellow: '#E5E510', blue: '#2472C8', magenta: '#BC3FBC', cyan: '#11A8CD', white: '#E5E5E5',
    brightBlack: '#666666', brightRed: '#F14C4C', brightGreen: '#23D18B', brightYellow: '#F5F543', brightBlue: '#3B8EEA',
    brightMagenta: '#D670D6', brightCyan: '#29B8DB', brightWhite: '#E5E5E5',
  },
};
window.WA_THEME_DEFAULT = 'Campbell Powershell';

// The scheme as xterm wants it (selection colour added), and the page's terminal background set to match.
window.waTheme = (name) => {
  const t = window.WA_THEMES[name] || window.WA_THEMES[window.WA_THEME_DEFAULT];
  document.documentElement.style.setProperty('--term-bg', t.background);
  document.documentElement.style.setProperty('--term-fg', t.foreground);
  window.WA_TERM_COLORS = t; // for output drawn outside xterm (the command panels)
  return { ...t, cursorAccent: t.background, selectionBackground: 'rgba(255, 255, 255, 0.3)' };
};
window.WA_TERM_THEME = window.waTheme(window.WA_THEME_DEFAULT);
