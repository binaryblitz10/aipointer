import { app, dialog, ipcMain, screen, shell, BrowserWindow } from 'electron';
import { CHANNELS } from './channels';
import {
  sendToPromptWindow,
  destroyPromptWindow,
  resizePromptWindow,
  createSettingsWindow,
} from '../windows/prompt-window';
import { getPermissions, openSystemSettings, resetScreenRecordingCache } from '../permissions';
import { endAIMode, startAIModeManually } from '../input/trigger';
import { getSettings, setSettings } from '../store/settings';
import { captureAroundCursor, captureRectFromDisplay } from '../capture/screenshot';
import { readClipboardText } from '../capture/clipboard';
import { streamCompletion, type StreamHandle } from '../llm/providers/router';
import { testProviderKey } from '../llm/providers/test-key';
import { fetchLinkMeta } from '../llm/link-meta';
import { saveResponse, withOverlaysLowered } from '../save/save';
import { getTemplate } from '../llm/templates';
import { transcribeAudio } from '../voice/transcribe';
import { synthesizeSpeech } from '../voice/tts';
import { describeToolForUI } from '../llm/tools';
import {
  clearAllSessions,
  getMaxContextTokens,
  listSessions,
  newSessionId,
  persistSession,
  resolveSessionRelativePath,
  shouldPersist,
  truncateForBudget,
  type ActiveSession,
} from '../memory/sessions';
import { SYSTEM_PROMPT, buildMessages, type Message } from '../llm/prompt';
import { getUpdater } from '../updater';
import type {
  CursorPosition,
  ProviderId,
  Settings,
  TemplateId,
  ToolActivity,
  ToolApprovalRequest,
} from '../types';

let currentStream: StreamHandle | null = null;
let pendingScreenshot: { b64: string; ts: number } | null = null;
let pendingScreenshotError: string | null = null;
let pendingClipboard: string = '';
let dismissedClipboard: string | null = null;
let activeSession: ActiveSession | null = null;

const pendingApprovals = new Map<string, (approved: boolean) => void>();

function startNewSession(imageB64: string, clip: string): void {
  activeSession = {
    id: newSessionId(),
    startedAt: Date.now(),
    imageB64,
    clipboard: clip,
    messages: [],
    firstPrompt: '',
    turnCount: 0,
    templateId: null,
    web: false,
  };
}

async function endActiveSession(): Promise<void> {
  if (!activeSession) return;
  const session = activeSession;
  activeSession = null;
  if (session.turnCount === 0) return;
  if (shouldPersist()) {
    await persistSession(session);
  }
}

export function triggerAIModeFromMenu(): void {
  startAIModeManually();
}

export function cancelCurrentStream(): void {
  if (currentStream) {
    currentStream.cancel();
    currentStream = null;
  }
}

export async function capturePendingScreenshot(cursor: { x: number; y: number }): Promise<void> {
  pendingScreenshot = null;
  pendingScreenshotError = null;
  try {
    const b64 = await captureAroundCursor(cursor);
    pendingScreenshot = { b64, ts: Date.now() };
  } catch (err) {
    pendingScreenshotError = err instanceof Error ? err.message : 'Screenshot failed';
    console.error('[handlers] pending screenshot failed:', pendingScreenshotError);
  }
}

export function clearPendingScreenshot(): void {
  pendingScreenshot = null;
  pendingScreenshotError = null;
}

export async function finalizeActiveSession(): Promise<void> {
  await endActiveSession();
}

const CLIPBOARD_PREVIEW_LEN = 80;

export function snapshotClipboard(): { preview: string | null; length: number } {
  pendingClipboard = readClipboardText();
  const length = pendingClipboard.length;
  if (length === 0) return { preview: null, length: 0 };
  const oneLine = pendingClipboard.replace(/\s+/g, ' ').trim();
  const preview = oneLine.length > CLIPBOARD_PREVIEW_LEN
    ? oneLine.slice(0, CLIPBOARD_PREVIEW_LEN) + '…'
    : oneLine;
  return { preview, length };
}

export function clearPendingClipboard(): void {
  pendingClipboard = '';
  dismissedClipboard = null;
}

export function dismissCurrentClipboard(): void {
  dismissedClipboard = readClipboardText();
  pendingClipboard = '';
}

export function pollClipboardIfChanged(): { preview: string | null; length: number } | null {
  const fresh = readClipboardText();
  if (dismissedClipboard !== null) {
    if (fresh === dismissedClipboard) return null;
    dismissedClipboard = null;
  }
  if (fresh === pendingClipboard) return null;
  pendingClipboard = fresh;
  const length = fresh.length;
  if (length === 0) return { preview: null, length: 0 };
  const oneLine = fresh.replace(/\s+/g, ' ').trim();
  const preview = oneLine.length > CLIPBOARD_PREVIEW_LEN
    ? oneLine.slice(0, CLIPBOARD_PREVIEW_LEN) + '…'
    : oneLine;
  return { preview, length };
}

export function broadcastClipboardContext(payload: { preview: string | null; length: number }): void {
  sendToPromptWindow(CHANNELS.ClipboardContext, payload);
}

function buildPayload(): CursorPosition {
  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  return {
    x: cursor.x - display.workArea.x,
    y: cursor.y - display.workArea.y,
    displayId: display.id,
  };
}

export function registerIpcHandlers(): void {
  ipcMain.handle(CHANNELS.PermissionsGet, () => getPermissions());

  ipcMain.handle(CHANNELS.PermissionsOpen, (_e, kind: 'accessibility' | 'screen-recording') => {
    resetScreenRecordingCache();
    return openSystemSettings(kind);
  });

  ipcMain.handle(CHANNELS.AIModeCancel, () => {
    cancelCurrentStream();
    endAIMode();
  });

  ipcMain.handle(CHANNELS.ClipboardDismiss, () => {
    dismissCurrentClipboard();
  });

  ipcMain.handle(CHANNELS.SettingsGet, () => getSettings());
  ipcMain.handle(CHANNELS.SettingsSet, (_e, patch: Partial<Settings>) => setSettings(patch));
  ipcMain.handle(CHANNELS.ExternalOpen, async (_e, url: string) => {
    if (!/^https?:\/\//.test(url)) return;
    await shell.openExternal(url);
  });

  // Resize the current prompt window (renderer drives height based on content).
  ipcMain.on(CHANNELS.WindowResize, (_e, width: number, height: number) => {
    resizePromptWindow(width, height);
  });

  const runQuery = async (
    e: Electron.IpcMainInvokeEvent,
    prompt: string,
    options: { web?: boolean; templateId?: TemplateId },
  ) => {
    cancelCurrentStream();
    const sender = e.sender;

    if (!activeSession) {
      let imageB64: string;
      if (pendingScreenshot) {
        imageB64 = pendingScreenshot.b64;
      } else if (pendingScreenshotError) {
        sender.send(CHANNELS.LLMError, { message: pendingScreenshotError });
        return;
      } else {
        try {
          const cursor = screen.getCursorScreenPoint();
          imageB64 = await captureAroundCursor(cursor);
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Screenshot failed';
          sender.send(CHANNELS.LLMError, { message });
          return;
        }
      }
      startNewSession(imageB64, pendingClipboard);
    }

    if (!activeSession) return;

    const sendActivity = (activity: ToolActivity) => {
      if (!sender.isDestroyed()) sender.send(CHANNELS.ToolActivity, activity);
    };

    const requestToolApproval = (
      id: string,
      name: string,
      args: Record<string, unknown>,
    ) =>
      new Promise<boolean>((resolve) => {
        const req: ToolApprovalRequest = {
          id,
          name,
          label: describeToolForUI(name, args),
          args,
        };
        pendingApprovals.set(id, resolve);
        if (!sender.isDestroyed()) sender.send(CHANNELS.ToolApprovalRequest, req);
      });

    const liveClipboardRaw = readClipboardText();
    const liveClipboard =
      dismissedClipboard !== null && liveClipboardRaw === dismissedClipboard
        ? ''
        : liveClipboardRaw;
    if (liveClipboard !== activeSession.clipboard) {
      activeSession.clipboard = liveClipboard;
      const preview = liveClipboard.replace(/\s+/g, ' ').trim();
      const previewCap = preview.length > 80 ? preview.slice(0, 80) + '…' : preview;
      sendToPromptWindow(CHANNELS.ClipboardContext, {
        preview: liveClipboard ? previewCap : null,
        length: liveClipboard.length,
      });
    }

    let messages: Message[];
    if (activeSession.messages.length === 0) {
      const initial = buildMessages(prompt, activeSession.imageB64, activeSession.clipboard);
      messages = initial;
      activeSession.firstPrompt = prompt;
      activeSession.templateId = options.templateId ?? null;
      activeSession.web = !!options.web;
    } else {
      const turnText = activeSession.clipboard
        ? `${prompt}\n\nSelected text from clipboard:\n${activeSession.clipboard}`
        : prompt;
      messages = [...activeSession.messages, { role: 'user', content: turnText }];
    }
    messages = truncateForBudget(messages, getMaxContextTokens());

    let turnAssistantText = '';
    activeSession.turnCount += 1;

    currentStream = streamCompletion(
      prompt,
      activeSession.imageB64,
      activeSession.clipboard,
      {
        onChunk: (text) => {
          turnAssistantText += text;
          if (!sender.isDestroyed()) sender.send(CHANNELS.LLMChunk, { text });
        },
        onToolStart: (id, label, name, args) => {
          sendActivity({ kind: 'start', id, name, label, args });
        },
        onToolEnd: (id, name, ok, summary) => {
          if (!sender.isDestroyed()) sender.send(CHANNELS.ToolApprovalCleared, id);
          sendActivity({ kind: 'end', id, name, ok, summary });
        },
        onDone: () => {
          currentStream = null;
          if (activeSession) {
            const sess = activeSession;
            if (sess.messages.length === 0) {
              sess.messages = messages.slice();
            } else {
              sess.messages.push({ role: 'user', content: prompt });
            }
            sess.messages.push({ role: 'assistant', content: turnAssistantText });
          }
          if (!sender.isDestroyed()) sender.send(CHANNELS.LLMDone);
        },
        onError: (message) => {
          currentStream = null;
          if (!sender.isDestroyed()) sender.send(CHANNELS.LLMError, { message });
        },
      },
      {
        web: options.web,
        templateId: options.templateId,
        requestToolApproval,
        existingMessages: messages,
      },
    );
  };

  ipcMain.handle(CHANNELS.LLMQuery, async (e, prompt: string) => {
    await runQuery(e, prompt, {});
  });

  ipcMain.handle(
    CHANNELS.LLMQueryOptions,
    async (
      e,
      prompt: string,
      options: { web?: boolean; templateId?: TemplateId },
    ) => {
      await runQuery(e, prompt, options ?? {});
    },
  );

  ipcMain.handle(CHANNELS.FetchLinkMeta, async (_e, url: string) => {
    if (typeof url !== 'string') return null;
    return await fetchLinkMeta(url);
  });

  ipcMain.on(CHANNELS.Quit, () => {
    app.quit();
  });

  ipcMain.on(CHANNELS.OpenSettings, () => {
    createSettingsWindow();
  });

  ipcMain.handle(
    CHANNELS.SaveResponse,
    async (
      _e,
      payload: { prompt: string; markdown: string; web: boolean },
    ) => {
      return await saveResponse(payload);
    },
  );

  ipcMain.handle(CHANNELS.PickWorkspaceFolder, async () => {
    const result = await withOverlaysLowered(() =>
      dialog.showOpenDialog({
        title: 'Choose AIPointer workspace folder',
        defaultPath: getSettings().workspaceFolder,
        properties: ['openDirectory', 'createDirectory'],
        buttonLabel: 'Choose folder',
      }),
    );
    if (result.canceled || result.filePaths.length === 0) return null;
    const folder = result.filePaths[0];
    setSettings({ workspaceFolder: folder });
    return folder;
  });

  ipcMain.handle(CHANNELS.AppVersion, () => app.getVersion());

  ipcMain.handle(
    CHANNELS.TestProviderKey,
    async (_e, payload: { provider: ProviderId; apiKey: string }) => {
      return await testProviderKey(payload.provider, payload.apiKey);
    },
  );

  ipcMain.handle(CHANNELS.ListSessions, () => listSessions());
  ipcMain.handle(CHANNELS.RevealSession, async (_e, rel: string) => {
    const resolved = resolveSessionRelativePath(rel);
    if (!resolved) return;
    shell.showItemInFolder(resolved);
  });
  ipcMain.handle(CHANNELS.ClearSessions, () => clearAllSessions());

  ipcMain.handle(CHANNELS.SynthesizeSpeech, async (_e, text: string) => {
    try {
      const result = await synthesizeSpeech(text);
      return result;
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'TTS failed' };
    }
  });

  ipcMain.handle(CHANNELS.UpdatesCheck, async () => {
    const result = await getUpdater().runCheck(false);
    return result;
  });

  ipcMain.handle(CHANNELS.UpdatesInstall, async () => {
    const updater = getUpdater();
    if (updater.hasPendingInstall()) {
      updater.installDownloaded();
      return;
    }
    const state = await updater.downloadPending();
    if (state.status === 'downloaded') {
      updater.installDownloaded();
    }
  });

  ipcMain.on(CHANNELS.ToolApprovalRespond, (_e, id: string, approved: boolean) => {
    const resolve = pendingApprovals.get(id);
    if (!resolve) return;
    pendingApprovals.delete(id);
    resolve(!!approved);
  });

  ipcMain.on(CHANNELS.TriggerAIMode, () => {
    triggerAIModeFromMenu();
  });

  ipcMain.handle(
    CHANNELS.TranscribeAudio,
    async (_e, audioBase64: string, mimeType: string) => {
      try {
        return await transcribeAudio(audioBase64, mimeType);
      } catch (err) {
        return err instanceof Error ? `__error__:${err.message}` : '__error__:unknown';
      }
    },
  );
}

export function broadcastAIModeStart(): void {
  const payload = buildPayload();
  sendToPromptWindow(CHANNELS.AIModeStart, payload);
}

export function broadcastAIModeEnd(): void {
  sendToPromptWindow(CHANNELS.AIModeEnd);
  destroyPromptWindow();
}

export function broadcastCursorPosition(): void {
  const payload = buildPayload();
  sendToPromptWindow(CHANNELS.CursorPosition, payload);
}

export function broadcastSettingsOpen(): void {
  createSettingsWindow();
}
