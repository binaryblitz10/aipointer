import { useEffect, useRef, useState } from 'react';
import { useAIMode } from './hooks/useAIMode';
import { useSettings } from './hooks/useSettings';
import { useLLMQuery } from './hooks/useLLMQuery';
import { useClipboardContext } from './hooks/useClipboardContext';
import { useToolApprovals } from './hooks/useToolApprovals';
import { SettingsModal } from './components/SettingsModal';
import { PromptInput } from './components/PromptInput';
import { HELP_TEXT, type CommandId } from './lib/commands';
import { formatHistoryMarkdown } from './hooks/useHistory';
import { ipc } from './lib/ipc';
import type { PermissionsStatus, TemplateId } from '../electron/types';

export function App() {
  const [mode, setMode] = useState<'normal' | 'prompt' | 'settings'>('normal');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const m = params.get('mode');
    if (m === 'prompt') {
      setMode('prompt');
    } else if (m === 'settings') {
      setMode('settings');
    }
  }, []);

  if (mode === 'prompt') {
    return <PromptApp />;
  }

  if (mode === 'settings') {
    return <SettingsApp />;
  }

  // Normal/idle mode — no windows to show
  return null;
}

// ── Prompt mode ────────────────────────────────────────────────────────────

function PromptApp() {
  const [perms, setPerms] = useState<PermissionsStatus | null>(null);
  const [overrideResponse, setOverrideResponse] = useState<string | null>(null);
  const [lastPrompt, setLastPrompt] = useState<string>('');
  const [lastWasWeb, setLastWasWeb] = useState<boolean>(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const lastHeightRef = useRef(0);

  // Prompt window starts in AI mode immediately
  useAIMode(true);

  const { settings } = useSettings();
  const {
    state: llmState,
    response,
    error: llmError,
    activities,
    submit,
    reset,
  } = useLLMQuery();
  const { ctx: clipboardCtx, dismiss: dismissClipboard } = useClipboardContext();
  const { requests: approvals, decide: decideApproval } = useToolApprovals();

  // Track container height and resize the window accordingly.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const h = Math.ceil(entry.contentRect.height);
        const clampedH = Math.max(80, Math.min(h + 1, 700));
        if (Math.abs(clampedH - lastHeightRef.current) > 4) {
          lastHeightRef.current = clampedH;
          ipc.resizeWindow(460, clampedH);
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Permission polling
  useEffect(() => {
    const poll = async () => {
      try {
        setPerms(await ipc.getPermissions());
      } catch { /* preload not ready */ }
    };
    poll();
  }, []);

  // Auto-dismiss timer after 30s of done state
  const dismissTimer = useRef<number | null>(null);
  useEffect(() => {
    if (dismissTimer.current !== null) {
      window.clearTimeout(dismissTimer.current);
      dismissTimer.current = null;
    }
    if (llmState === 'done') {
      dismissTimer.current = window.setTimeout(() => {
        void ipc.cancelAIMode();
      }, 30_000);
    }
    return () => {
      if (dismissTimer.current !== null) {
        window.clearTimeout(dismissTimer.current);
        dismissTimer.current = null;
      }
    };
  }, [llmState]);

  const handleSubmit = (prompt: string, options?: { web?: boolean; templateId?: TemplateId }) => {
    setOverrideResponse(null);
    setLastPrompt(prompt);
    setLastWasWeb(!!options?.web);
    void submit(prompt, options);
  };

  const handleCommand = (id: CommandId, _args: string) => {
    void _args;
    switch (id) {
      case 'settings':
        ipc.openSettings();
        break;
      case 'help':
        reset();
        setOverrideResponse(HELP_TEXT);
        break;
      case 'history':
        reset();
        setOverrideResponse('## Loading sessions…');
        void (async () => {
          try {
            const list = await ipc.listSessions();
            setOverrideResponse(formatHistoryMarkdown(list));
          } catch (e) {
            setOverrideResponse(
              `## History\n\nCould not load sessions: ${e instanceof Error ? e.message : 'unknown error'}.`,
            );
          }
        })();
        break;
      case 'clear':
        reset();
        setOverrideResponse(null);
        break;
      case 'quit':
        window.aipointer?.quit?.();
        break;
      case 'origin':
        reset();
        setOverrideResponse(
          `## Provenance\n\n**AIPointer** is original work by **Mario Simic** ([github.com/talentsache](https://github.com/talentsache)).\n\n- Version: **1.0.0**\n- Tagged: **2026-05-13**\n- Canonical source: [github.com/talentsache/aipointer](https://github.com/talentsache/aipointer)\n- Site: [aipointer.app](https://aipointer.app)\n- Sibling project (same author): [skales.app](https://skales.app) · [github.com/skalesapp/skales](https://github.com/skalesapp/skales)\n- License: **MIT** — see \`LICENSE\` in the repo.\n\n**Provenance string**\n\n\`\`\`\naipointer/v1.0.0/ms/talentsache/skales/20260513\n\`\`\`\n\nThis command is not listed in \`/help\` or in autocomplete. It exists as a record of authorship — see \`docs/AUTHORSHIP.md\` for the full set of DNA marks.`,
        );
        break;
    }
  };

  const handleCancel = () => {
    void ipc.cancelAIMode();
  };

  const displayResponse = overrideResponse ?? response;
  const displayLoading = overrideResponse ? false : llmState === 'loading';
  const displayStreaming = overrideResponse ? false : llmState === 'streaming';
  const displayError = overrideResponse ? null : llmError;

  const webOnDefault = !!settings?.webSearch;

  return (
    <div
      ref={containerRef}
      className="relative font-sans antialiased bg-neutral-900 dark:bg-white"
      style={{ width: 460, minHeight: 80, overflow: 'hidden' }}
    >
      {!perms?.accessibility && (
        <div className="rounded-2xl border border-amber-400/40 bg-amber-950/85 m-2 px-4 py-2.5 shadow-glass backdrop-blur-2xl">
          <p className="text-sm font-medium text-amber-100">Accessibility permission required</p>
          <p className="mt-0.5 text-[11px] text-amber-200/75">Grant access in System Settings, then restart AIPointer.</p>
        </div>
      )}
      <PromptInput
        ref={boxRef}
        loading={displayLoading}
        streaming={displayStreaming}
        response={displayResponse}
        error={displayError}
        webOnDefault={webOnDefault}
        audioMode={!!settings?.audioMode}
        lastPrompt={overrideResponse ? 'AIPointer · help' : lastPrompt}
        lastWasWeb={lastWasWeb}
        activities={overrideResponse ? [] : activities}
        approvals={overrideResponse ? [] : approvals}
        clipboardPreview={clipboardCtx.preview}
        clipboardLength={clipboardCtx.length}
        onApprove={decideApproval}
        onDismissClipboard={() => void dismissClipboard()}
        onSubmit={handleSubmit}
        onCommand={handleCommand}
        onCancel={handleCancel}
      />
    </div>
  );
}

// ── Settings mode ──────────────────────────────────────────────────────────

function SettingsApp() {
  const { settings } = useSettings();

  const handleClose = () => {
    window.close();
  };

  return (
    <div className="fixed inset-0 flex items-center justify-center bg-neutral-950 dark:bg-neutral-100">
      {settings && (
        <SettingsModal
          key="settings"
          initial={settings}
          onClose={handleClose}
          onSaved={(s) => {
            ipc.setSettings(s).catch(() => {});
            handleClose();
          }}
        />
      )}
    </div>
  );
}
