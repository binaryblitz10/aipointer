import { uIOhook, UiohookKey, type UiohookKeyboardEvent, type UiohookMouseEvent } from 'uiohook-napi';
import { getSettings } from '../store/settings';

const HOLD_KEY_MS = 200;
const HOLD_MOUSE_MS = 250;
const RIGHT_MOUSE_BUTTON = 2;

// User-selectable trigger. Read from settings every keydown so settings
// changes take effect immediately without restarting the app.
const HOTKEY_MAP: Record<string, number> = {
  MetaRight: UiohookKey.MetaRight,
  CtrlRight: UiohookKey.CtrlRight,
  AltRight: UiohookKey.AltRight,
  ShiftRight: UiohookKey.ShiftRight,
};

function currentTriggerKeycode(): number {
  const hk = getSettings().triggerHotkey;
  return HOTKEY_MAP[hk] ?? (process.platform === 'darwin' ? UiohookKey.MetaRight : UiohookKey.CtrlRight);
}

type State = 'idle' | 'pending' | 'active';
type PendingKind = 'key' | 'mouse';

type Listeners = {
  onStart: () => void;
  onEnd: () => void;
};

let state: State = 'idle';
let pendingTimer: NodeJS.Timeout | null = null;
let pendingKind: PendingKind | null = null;
let listeners: Listeners | null = null;
let attached = false;

function clearPending(): void {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  pendingKind = null;
  if (state === 'pending') state = 'idle';
}

function fireStart(): void {
  if (state === 'active') return;
  state = 'active';
  listeners?.onStart();
}

function fireEnd(): void {
  if (state !== 'active') return;
  state = 'idle';
  listeners?.onEnd();
}

function onKeydown(e: UiohookKeyboardEvent): void {
  if (e.keycode === UiohookKey.Escape) {
    if (state === 'active') fireEnd();
    else clearPending();
    return;
  }
  if (e.keycode !== currentTriggerKeycode()) return;
  if (state === 'active') return;
  if (state !== 'idle') return;
  state = 'pending';
  pendingKind = 'key';
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    pendingKind = null;
    fireStart();
  }, HOLD_KEY_MS);
}

function onKeyup(e: UiohookKeyboardEvent): void {
  if (e.keycode !== currentTriggerKeycode()) return;
  if (state === 'pending' && pendingKind === 'key') {
    clearPending();
  }
}

function onMousedown(e: UiohookMouseEvent): void {
  if (e.button !== RIGHT_MOUSE_BUTTON) return;
  if (state !== 'idle') return;
  state = 'pending';
  pendingKind = 'mouse';
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    pendingKind = null;
    fireStart();
  }, HOLD_MOUSE_MS);
}

function onMouseup(e: UiohookMouseEvent): void {
  if (e.button !== RIGHT_MOUSE_BUTTON) return;
  if (state === 'pending' && pendingKind === 'mouse') {
    clearPending();
  }
}

export function startTriggerDetection(l: Listeners): void {
  if (attached) return;
  listeners = l;
  uIOhook.on('keydown', onKeydown);
  uIOhook.on('keyup', onKeyup);
  uIOhook.on('mousedown', onMousedown);
  uIOhook.on('mouseup', onMouseup);
  attached = true;
}

export function stopTriggerDetection(): void {
  if (!attached) return;
  uIOhook.off('keydown', onKeydown);
  uIOhook.off('keyup', onKeyup);
  uIOhook.off('mousedown', onMousedown);
  uIOhook.off('mouseup', onMouseup);
  attached = false;
  clearPending();
  state = 'idle';
  listeners = null;
}

export function endAIMode(): void {
  fireEnd();
}

export function startAIModeManually(): void {
  if (state === 'active') return;
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  pendingKind = null;
  fireStart();
}

export function getAIModeState(): State {
  return state;
}
