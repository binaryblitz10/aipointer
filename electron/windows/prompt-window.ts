import { BrowserWindow, app, screen } from 'electron';
import { join } from 'node:path';

const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL;
const ENABLE_SANDBOX = app.isPackaged;
const PROMPT_WIDTH = 460;

let promptWindow: BrowserWindow | null = null;

export function createPromptWindow(cursorPoint?: { x: number; y: number }): BrowserWindow {
  if (promptWindow && !promptWindow.isDestroyed()) {
    promptWindow.focus();
    return promptWindow;
  }

  const cursor = cursorPoint ?? screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const wa = display.workArea;
  const localX = cursor.x - wa.x;
  const localY = cursor.y - wa.y;

  // Position to the right of cursor if it fits, otherwise to the left
  const CURSOR_GAP = 28;
  const flipLeft = localX + CURSOR_GAP + PROMPT_WIDTH > wa.width - 20;
  const winX = flipLeft
    ? wa.x + Math.max(0, localX - CURSOR_GAP - PROMPT_WIDTH)
    : wa.x + Math.min(localX + CURSOR_GAP, wa.width - PROMPT_WIDTH - 10);
  const idealY = localY - 28;
  const winY = wa.y + Math.max(wa.y + 20, Math.min(wa.y + wa.height - 400, wa.y + idealY));

  const win = new BrowserWindow({
    width: PROMPT_WIDTH,
    height: 160,
    x: Math.round(winX),
    y: Math.round(winY),
    frame: false,
    transparent: false,
    backgroundColor: '#171717',
    hasShadow: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    focusable: true,
    show: false,
    type: process.platform === 'darwin' ? 'panel' : undefined,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: ENABLE_SANDBOX,
      backgroundThrottling: false,
    },
  });

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(`${VITE_DEV_SERVER_URL}?mode=prompt`);
  } else {
    win.loadFile(join(__dirname, '../dist/index.html'), {
      query: { mode: 'prompt' },
    });
  }

  win.once('ready-to-show', () => {
    win.showInactive();
  });

  win.on('closed', () => {
    promptWindow = null;
  });

  promptWindow = win;
  return win;
}

export function resizePromptWindow(width: number, height: number): void {
  const w = promptWindow;
  if (w && !w.isDestroyed()) {
    w.setSize(Math.round(width), Math.round(height));
  }
}

export function sendToPromptWindow(channel: string, ...args: unknown[]): void {
  const w = promptWindow;
  if (w && !w.isDestroyed()) {
    w.webContents.send(channel, ...args);
  }
}

export function sendToAllPromptWindows(channel: string, ...args: unknown[]): void {
  sendToPromptWindow(channel, ...args);
}

export function getPromptWindow(): BrowserWindow | null {
  return promptWindow && !promptWindow.isDestroyed() ? promptWindow : null;
}

export function destroyPromptWindow(): void {
  const w = promptWindow;
  if (w && !w.isDestroyed()) {
    w.destroy();
  }
  promptWindow = null;
}

// Used when settings is opened from tray while app is idle — creates a larger
// settings window instead of the prompt window.
let settingsWindow: BrowserWindow | null = null;

export function createSettingsWindow(): BrowserWindow {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return settingsWindow;
  }

  const primary = screen.getPrimaryDisplay();
  const wa = primary.workArea;
  const w = 780;
  const h = 740;
  const x = wa.x + Math.round((wa.width - w) / 2);
  const y = wa.y + Math.round((wa.height - h) / 2);

  const win = new BrowserWindow({
    width: w,
    height: h,
    x,
    y,
    frame: false,
    transparent: false,
    hasShadow: true,
    resizable: false,
    movable: true,
    fullscreenable: false,
    skipTaskbar: false,
    focusable: true,
    show: false,
    type: process.platform === 'darwin' ? 'panel' : undefined,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: ENABLE_SANDBOX,
    },
  });

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(`${VITE_DEV_SERVER_URL}?mode=settings`);
  } else {
    win.loadFile(join(__dirname, '../dist/index.html'), {
      query: { mode: 'settings' },
    });
  }

  win.once('ready-to-show', () => {
    win.showInactive();
  });

  win.on('closed', () => {
    settingsWindow = null;
  });

  settingsWindow = win;
  return win;
}

export function destroySettingsWindow(): void {
  const w = settingsWindow;
  if (w && !w.isDestroyed()) {
    w.destroy();
  }
  settingsWindow = null;
}
