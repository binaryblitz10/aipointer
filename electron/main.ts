import { app, BrowserWindow, dialog, screen } from 'electron';
import { promises as fsp } from 'node:fs';

export const AIPOINTER_PROVENANCE = 'aipointer/v1.0.0/ms/talentsache/skales/20260513';
import { destroyPromptWindow, createPromptWindow } from './windows/prompt-window';
import { startGlobalHook, stopGlobalHook, isGlobalHookStarted } from './input/global-hook';
import { startTriggerDetection, stopTriggerDetection } from './input/trigger';
import { startCursorTracking, stopCursorTracking } from './input/cursor';
import {
  registerIpcHandlers,
  broadcastAIModeStart,
  broadcastAIModeEnd,
  cancelCurrentStream,
  capturePendingScreenshot,
  clearPendingScreenshot,
  snapshotClipboard,
  clearPendingClipboard,
  broadcastClipboardContext,
  finalizeActiveSession,
  pollClipboardIfChanged,
} from './ipc/handlers';
import { getPermissionsSync, promptAccessibility, openSystemSettings } from './permissions';
import { canCaptureScreen } from './capture/screenshot';
import { createTray, destroyTray } from './tray/tray';
import { getAppIconPath } from './tray/icon';
import { destroyAboutWindow } from './windows/about';
import { setupUpdater } from './updater';
import { getSettings } from './store/settings';

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException:', err);
});

app.setName('AIPointer');

const ABOUT_BASE: Electron.AboutPanelOptionsOptions = {
  applicationName: 'AIPointer',
  applicationVersion: app.getVersion(),
  version: app.getVersion(),
  copyright:
    'Built by Mario Simic — MIT licensed.\nNo telemetry, no analytics, no cloud.\nPowered by Skales.',
  website: 'https://aipointer.app',
  authors: ['Mario Simic'],
  credits:
    'aipointer.app · github.com/talentsache/aipointer · github.com/talentsache · skales.app',
};
app.setAboutPanelOptions(ABOUT_BASE);
void getAppIconPath()
  .then((iconPath) => app.setAboutPanelOptions({ ...ABOUT_BASE, iconPath }))
  .catch((err) => console.warn('[main] could not set About icon', err));

if (process.platform === 'darwin' && app.dock) {
  app.dock.hide();
}

let hookRetryTimer: NodeJS.Timeout | null = null;
let clipboardPollTimer: NodeJS.Timeout | null = null;

function startClipboardPoll(): void {
  if (clipboardPollTimer) return;
  clipboardPollTimer = setInterval(() => {
    const change = pollClipboardIfChanged();
    if (change) broadcastClipboardContext(change);
  }, 400);
}

function stopClipboardPoll(): void {
  if (clipboardPollTimer) {
    clearInterval(clipboardPollTimer);
    clipboardPollTimer = null;
  }
}

function tryStartHook(): boolean {
  if (isGlobalHookStarted()) return true;
  const perms = getPermissionsSync();
  if (!perms.accessibility) return false;
  if (!startGlobalHook()) return false;
  startTriggerDetection({
    onStart: () => {
      // Capture screenshot BEFORE creating the prompt window, so the
      // screenshot doesn't include the prompt UI.
      const cursor = screen.getCursorScreenPoint();
      const clipSnap = snapshotClipboard();
      void capturePendingScreenshot(cursor).finally(() => {
        createPromptWindow(cursor);
        broadcastAIModeStart();
        broadcastClipboardContext(clipSnap);
      });
      startClipboardPoll();
    },
    onEnd: () => {
      stopClipboardPoll();
      cancelCurrentStream();
      clearPendingScreenshot();
      clearPendingClipboard();
      void finalizeActiveSession();
      broadcastAIModeEnd();
    },
  });

  startCursorTracking();
  console.log('[main] global hook started, trigger detection attached');
  return true;
}

function setup(): void {
  registerIpcHandlers();
  void createTray();

  setupUpdater(() => getSettings().autoCheckUpdates === true);

  if (process.platform === 'darwin') {
    promptAccessibility();
    canCaptureScreen().then((can) => {
      console.log('[main] screen recording effectively granted:', can);
      if (!can) {
        console.log('[main] opening Screen Recording settings (one-time auto-open)');
        void openSystemSettings('screen-recording');
      }
    });
  }

  if (!tryStartHook()) {
    console.log('[main] accessibility not granted, polling every 2s');
    hookRetryTimer = setInterval(() => {
      if (tryStartHook() && hookRetryTimer) {
        clearInterval(hookRetryTimer);
        hookRetryTimer = null;
      }
    }, 2000);
  }
}

async function handleFatalInitError(err: unknown): Promise<void> {
  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : 'Unknown error';
  console.error('[main] fatal init error:', err);

  let choice: Electron.MessageBoxReturnValue;
  try {
    choice = await dialog.showMessageBox({
      type: 'error',
      title: 'AIPointer could not start',
      message: 'AIPointer ran into a problem while starting up.',
      detail:
        `${message}\n\n` +
        'You can reset AIPointer to factory settings and quit. Your saved ' +
        'sessions in the workspace folder will not be touched, but your ' +
        'API keys and preferences will be cleared. After quitting, launch ' +
        'AIPointer again to start fresh.',
      buttons: ['Reset settings and quit', 'Quit'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
  } catch {
    app.exit(1);
    return;
  }

  if (choice.response === 0) {
    try {
      const userData = app.getPath('userData');
      await fsp.rm(userData, { recursive: true, force: true });
      console.log(`[main] wiped userData at ${userData}`);
    } catch (wipeErr) {
      console.warn('[main] could not wipe userData:', wipeErr);
    }
  }
  app.exit(0);
}

app.whenReady().then(async () => {
  try {
    setup();
  } catch (err) {
    await handleFatalInitError(err);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) setup();
});

app.on('before-quit', () => {
  if (hookRetryTimer) {
    clearInterval(hookRetryTimer);
    hookRetryTimer = null;
  }
  stopCursorTracking();
  stopTriggerDetection();
  stopGlobalHook();
  destroyTray();
  destroyAboutWindow();
  destroyPromptWindow();
});
