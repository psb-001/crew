import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { JSX } from 'react';
import {
  AlertTriangle,
  Code2,
  Eye,
  FileCode2,
  FolderOpen,
  GitCompare,
  Image as ImageIcon,
  RefreshCw,
  Save,
  WrapText,
  ZoomIn,
  ZoomOut,
  RotateCcw,
} from 'lucide-react';
import { useCrewStore } from '../../lib/store';
import { renderSafeMarkdown } from '../../lib/markdown';
import type { FileReadResult } from '../../../shared/ipc';

interface CachedDraft {
  content: string;
  baseSha256: string;
}

// Preserves unsaved edits when switching tabs and returning to the same file.
const unsavedBufferCache = new Map<string, CachedDraft>();

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isMarkdownPath(p: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(p);
}

interface DiskConflictState {
  diskSha256: string;
  diskContent: string;
  showInlineCompare: boolean;
}

export function CodeEditorTab({
  relativePath,
  checkoutPath,
}: {
  relativePath: string;
  checkoutPath: string;
}): JSX.Element {
  const { prefs, markFileDirty, openDiffTab, refreshFilesAndGit, notify } = useCrewStore();
  const isDark = prefs.theme !== 'light';
  const cacheKey = `${checkoutPath}::${relativePath}`;

  const [file, setFile] = useState<FileReadResult | null>(null);
  const [content, setContent] = useState<string>('');
  const [savedContent, setSavedContent] = useState<string>('');
  const [baseSha256, setBaseSha256] = useState<string>('');
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [wordWrap, setWordWrap] = useState<boolean>(prefs.wordWrap);
  const [mdMode, setMdMode] = useState<'source' | 'preview'>('source');
  const [imageZoom, setImageZoom] = useState<'fit' | number>('fit');
  const [imageDims, setImageDims] = useState<{ w: number; h: number } | null>(null);
  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({ line: 1, col: 1 });
  const [conflict, setConflict] = useState<DiskConflictState | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const lastSavedShaRef = useRef<string>('');

  const isDirty = file !== null && !file.isBinary && !file.isImage && content !== savedContent;
  const isMd = useMemo(() => isMarkdownPath(relativePath), [relativePath]);

  const loadFromDisk = useCallback(
    async (opts?: { forceDiscardDraft?: boolean }) => {
      setLoading(true);
      setError(null);
      try {
        const res = await window.crew.readFile(checkoutPath, relativePath);
        setFile(res);
        setBaseSha256(res.sha256);
        const diskText = res.content ?? '';
        setSavedContent(diskText);

        const cached = !opts?.forceDiscardDraft ? unsavedBufferCache.get(cacheKey) : undefined;
        if (cached && !res.isBinary && !res.isImage) {
          setContent(cached.content);
          if (cached.baseSha256 !== res.sha256) {
            setConflict({
              diskSha256: res.sha256,
              diskContent: diskText,
              showInlineCompare: false,
            });
          } else {
            setConflict(null);
          }
        } else {
          if (opts?.forceDiscardDraft) {
            unsavedBufferCache.delete(cacheKey);
          }
          setContent(diskText);
          setConflict(null);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [checkoutPath, relativePath, cacheKey],
  );

  useEffect(() => {
    setImageZoom('fit');
    setImageDims(null);
    setMdMode('source');
    void loadFromDisk();
  }, [loadFromDisk]);

  // Sync dirty indicator with store and local unsaved cache
  useEffect(() => {
    markFileDirty(relativePath, isDirty);
    if (isDirty) {
      unsavedBufferCache.set(cacheKey, { content, baseSha256 });
    } else {
      unsavedBufferCache.delete(cacheKey);
    }
  }, [isDirty, relativePath, cacheKey, content, baseSha256, markFileDirty]);

  // Watch external filesystem changes on this exact file
  useEffect(() => {
    const unsub = window.crew.onFsChanged((evt) => {
      const normalizedEvtPath = evt.relativePath.replace(/\\/g, '/');
      const normalizedRel = relativePath.replace(/\\/g, '/');
      if (evt.rootPath !== checkoutPath || normalizedEvtPath !== normalizedRel) return;

      void (async () => {
        try {
          const fresh = await window.crew.readFile(checkoutPath, relativePath);
          if (fresh.sha256 === lastSavedShaRef.current) return;
          if (fresh.sha256 === baseSha256) return;

          if (!isDirty) {
            setFile(fresh);
            setBaseSha256(fresh.sha256);
            setSavedContent(fresh.content ?? '');
            setContent(fresh.content ?? '');
            setConflict(null);
          } else if (!fresh.isBinary && !fresh.isImage) {
            setConflict({
              diskSha256: fresh.sha256,
              diskContent: fresh.content ?? '',
              showInlineCompare: false,
            });
          }
        } catch {
          // File may be mid-write or temporarily moved
        }
      })();
    });
    return () => unsub();
  }, [checkoutPath, relativePath, baseSha256, isDirty]);

  const handleSave = useCallback(
    async (overrideExpectedSha?: string) => {
      if (!file || file.isBinary || file.isImage || saving) return;
      setSaving(true);
      try {
        const expected = overrideExpectedSha ?? baseSha256;
        const result = await window.crew.writeFile(checkoutPath, relativePath, content, expected);
        if (result.conflict) {
          setConflict({
            diskSha256: result.currentDiskSha256 ?? '',
            diskContent: result.currentDiskContent ?? '',
            showInlineCompare: true,
          });
          notify('warning', `${relativePath} changed on disk before save. Choose how to resolve.`);
          return;
        }
        lastSavedShaRef.current = result.sha256;
        setBaseSha256(result.sha256);
        setSavedContent(content);
        setFile((prev) => (prev ? { ...prev, sha256: result.sha256, size: result.size } : prev));
        setConflict(null);
        unsavedBufferCache.delete(cacheKey);
        markFileDirty(relativePath, false);
        void refreshFilesAndGit();
        notify('success', `Saved ${relativePath}`);
      } catch (err) {
        notify('error', `Save failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSaving(false);
      }
    },
    [
      file,
      saving,
      baseSha256,
      checkoutPath,
      relativePath,
      content,
      cacheKey,
      markFileDirty,
      refreshFilesAndGit,
      notify,
    ],
  );

  // Keyboard shortcuts: Cmd/Ctrl+S save, Alt+Z word wrap, Shift+Cmd/Ctrl+V markdown preview
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSave();
      } else if (e.altKey && !mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        setWordWrap((w) => !w);
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'v' && isMd) {
        e.preventDefault();
        setMdMode((m) => (m === 'source' ? 'preview' : 'source'));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSave, isMd]);

  const updateCursorFromTextarea = useCallback((el: HTMLTextAreaElement) => {
    const start = el.selectionStart ?? 0;
    const before = el.value.slice(0, start);
    const lines = before.split('\n');
    setCursorPos({ line: lines.length, col: (lines[lines.length - 1]?.length ?? 0) + 1 });
  }, []);

  const lineCount = useMemo(() => Math.max(1, content.split('\n').length), [content]);
  const lineNumbers = useMemo(() => {
    const arr = new Array<number>(lineCount);
    for (let i = 0; i < lineCount; i++) arr[i] = i + 1;
    return arr;
  }, [lineCount]);

  const renderedMarkdownHtml = useMemo(() => {
    if (!isMd || mdMode !== 'preview') return '';
    return renderSafeMarkdown(content);
  }, [isMd, mdMode, content]);

  const breadcrumbs = useMemo(() => relativePath.split('/').filter(Boolean), [relativePath]);

  const palette = isDark
    ? {
        bg: 'var(--bg-canvas, oklch(0.145 0.004 285))',
        surface: 'var(--bg-surface, #1b1b1f)',
        surface2: 'var(--bg-elevated, #232329)',
        border: 'var(--border-subtle, rgba(255,255,255,0.09))',
        text: 'var(--ink, #eeedf2)',
        secondary: 'var(--ink-secondary, #b5b3c0)',
        muted: 'var(--ink-muted, #848290)',
        accent: 'var(--accent-solid, oklch(0.59 0.17 354))',
        amberBg: 'var(--amber-soft, rgba(227, 181, 104, 0.12))',
        amberBorder: 'var(--amber-border, rgba(227, 181, 104, 0.35))',
        amberText: 'var(--amber, #f0ca86)',
        danger: 'var(--crimson, #e56b73)',
        gutterBg: 'var(--bg-subtle, #17171b)',
        activeLineGutter: 'var(--ink, #eeedf2)',
      }
    : {
        bg: 'var(--bg-canvas, oklch(0.96 0.008 82))',
        surface: 'var(--bg-surface, #f6f2e9)',
        surface2: 'var(--bg-elevated, #fbf9f4)',
        border: 'var(--border-subtle, rgba(38,35,30,0.12))',
        text: 'var(--ink, #23201b)',
        secondary: 'var(--ink-secondary, #4f4a40)',
        muted: 'var(--ink-muted, #787165)',
        accent: 'var(--accent-solid, oklch(0.51 0.17 358))',
        amberBg: 'var(--amber-soft, rgba(184, 124, 26, 0.12))',
        amberBorder: 'var(--amber-border, rgba(184, 124, 26, 0.35))',
        amberText: 'var(--amber, #8a580c)',
        danger: 'var(--crimson, #b93848)',
        gutterBg: 'var(--bg-subtle, #efe9dd)',
        activeLineGutter: 'var(--ink, #23201b)',
      };

  const buttonStyle: React.CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 26,
    padding: '0 8px',
    borderRadius: 6,
    border: `1px solid ${palette.border}`,
    background: 'transparent',
    color: palette.secondary,
    fontSize: 11.5,
    fontWeight: 500,
    cursor: 'pointer',
    flexShrink: 0,
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        background: palette.bg,
        color: palette.text,
      }}
    >
      {/* Toolbar */}
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          padding: '6px 14px',
          background: palette.surface,
          borderBottom: `1px solid ${palette.border}`,
          flexWrap: 'wrap',
          flexShrink: 0,
        }}
      >
        {/* Breadcrumb + Dirty + Metadata */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          <FileCode2 size={14} style={{ color: palette.muted, flexShrink: 0 }} />
          <nav
            aria-label="File path"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 12.5,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {breadcrumbs.map((part, idx) => (
              <React.Fragment key={`${part}-${idx}`}>
                {idx > 0 && <span style={{ color: palette.muted }}>/</span>}
                <span
                  style={{
                    color: idx === breadcrumbs.length - 1 ? palette.text : palette.muted,
                    fontWeight: idx === breadcrumbs.length - 1 ? 600 : 400,
                  }}
                >
                  {part}
                </span>
              </React.Fragment>
            ))}
          </nav>

          {isDirty && (
            <span
              title="Unsaved changes"
              style={{
                width: 7,
                height: 7,
                borderRadius: '50%',
                background: palette.accent,
                flexShrink: 0,
              }}
            />
          )}

          {file && (
            <span
              style={{
                fontSize: 11,
                fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
                color: palette.muted,
                marginLeft: 6,
                flexShrink: 0,
              }}
            >
              {file.sha256.slice(0, 8)} · {formatBytes(file.size)}
              {!file.isBinary && !file.isImage && (
                <>
                  {' '}
                  · Ln {cursorPos.line}, Col {cursorPos.col} · {lineCount} lines
                  {file.lineEnding !== 'none' ? ` · ${file.lineEnding.toUpperCase()}` : ''}
                </>
              )}
            </span>
          )}
        </div>

        {/* Actions */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {isMd && file && !file.isBinary && (
            <div
              style={{
                display: 'inline-flex',
                borderRadius: 6,
                border: `1px solid ${palette.border}`,
                overflow: 'hidden',
              }}
            >
              <button
                type="button"
                onClick={() => setMdMode('source')}
                style={{
                  ...buttonStyle,
                  border: 'none',
                  borderRadius: 0,
                  background: mdMode === 'source' ? palette.surface2 : 'transparent',
                  color: mdMode === 'source' ? palette.text : palette.muted,
                }}
              >
                <Code2 size={12} />
                Source
              </button>
              <button
                type="button"
                onClick={() => setMdMode('preview')}
                style={{
                  ...buttonStyle,
                  border: 'none',
                  borderLeft: `1px solid ${palette.border}`,
                  borderRadius: 0,
                  background: mdMode === 'preview' ? palette.surface2 : 'transparent',
                  color: mdMode === 'preview' ? palette.text : palette.muted,
                }}
              >
                <Eye size={12} />
                Preview
              </button>
            </div>
          )}

          {file && !file.isBinary && !file.isImage && (
            <>
              <button
                type="button"
                onClick={() => setWordWrap((w) => !w)}
                title="Toggle word wrap (⌥Z)"
                style={{
                  ...buttonStyle,
                  background: wordWrap ? palette.surface2 : 'transparent',
                  color: wordWrap ? palette.text : palette.muted,
                }}
              >
                <WrapText size={12} />
                Wrap
              </button>
              <button
                type="button"
                onClick={() => openDiffTab(relativePath, { checkoutPath })}
                title="Open Git diff for this file"
                style={buttonStyle}
              >
                <GitCompare size={12} />
                Diff
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => void loadFromDisk({ forceDiscardDraft: false })}
            title="Reload from disk"
            style={buttonStyle}
          >
            <RefreshCw size={12} />
            Reload
          </button>

          {file && !file.isBinary && !file.isImage && (
            <button
              type="button"
              disabled={!isDirty || saving}
              onClick={() => void handleSave()}
              title="Save file (⌘S)"
              style={{
                ...buttonStyle,
                background: isDirty ? palette.accent : 'transparent',
                borderColor: isDirty ? palette.accent : palette.border,
                color: isDirty ? '#fff' : palette.muted,
                opacity: isDirty && !saving ? 1 : 0.55,
                cursor: isDirty && !saving ? 'pointer' : 'default',
              }}
            >
              <Save size={12} />
              {saving ? 'Saving…' : 'Save'}
            </button>
          )}

          {file && (
            <button
              type="button"
              onClick={() => void window.crew.revealInFinder(file.absolutePath)}
              title="Reveal in Finder"
              style={buttonStyle}
            >
              <FolderOpen size={12} />
              Reveal
            </button>
          )}
        </div>
      </header>

      {/* External disk conflict banner */}
      {conflict && (
        <div
          role="alert"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: '10px 14px',
            background: palette.amberBg,
            borderBottom: `1px solid ${palette.amberBorder}`,
            color: palette.amberText,
            fontSize: 12.5,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <AlertTriangle size={15} />
              <span>
                <strong>File changed on disk</strong> (new SHA{' '}
                <code style={{ fontFamily: 'ui-monospace, monospace' }}>
                  {conflict.diskSha256.slice(0, 8)}
                </code>
                ) while you have unsaved edits.
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                onClick={() => void loadFromDisk({ forceDiscardDraft: true })}
                style={{ ...buttonStyle, borderColor: palette.amberBorder, color: palette.amberText }}
              >
                Reload from disk
              </button>
              <button
                type="button"
                onClick={() => void handleSave(conflict.diskSha256)}
                style={{
                  ...buttonStyle,
                  background: palette.accent,
                  borderColor: palette.accent,
                  color: '#fff',
                }}
              >
                Overwrite disk
              </button>
              <button
                type="button"
                onClick={() =>
                  setConflict((prev) =>
                    prev ? { ...prev, showInlineCompare: !prev.showInlineCompare } : null,
                  )
                }
                style={{ ...buttonStyle, borderColor: palette.amberBorder, color: palette.amberText }}
              >
                {conflict.showInlineCompare ? 'Hide comparison' : 'Compare diff'}
              </button>
              <button
                type="button"
                onClick={() => openDiffTab(relativePath, { checkoutPath })}
                style={{ ...buttonStyle, borderColor: palette.amberBorder, color: palette.amberText }}
              >
                Git diff tab
              </button>
            </div>
          </div>

          {conflict.showInlineCompare && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: 8,
                maxHeight: 200,
                overflow: 'auto',
                fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
                fontSize: 11.5,
              }}
            >
              <div
                style={{
                  background: palette.surface,
                  border: `1px solid ${palette.border}`,
                  borderRadius: 6,
                  padding: 8,
                  color: palette.text,
                }}
              >
                <div style={{ fontSize: 11, color: palette.muted, marginBottom: 4 }}>
                  Current disk content ({conflict.diskSha256.slice(0, 8)})
                </div>
                <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {conflict.diskContent}
                </pre>
              </div>
              <div
                style={{
                  background: palette.surface,
                  border: `1px solid ${palette.border}`,
                  borderRadius: 6,
                  padding: 8,
                  color: palette.text,
                }}
              >
                <div style={{ fontSize: 11, color: palette.muted, marginBottom: 4 }}>
                  Your unsaved buffer
                </div>
                <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {content}
                </pre>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Body */}
      <div style={{ flex: 1, minHeight: 0, position: 'relative', overflow: 'hidden', display: 'flex' }}>
        {loading ? (
          <div
            style={{
              flex: 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: palette.muted,
              fontSize: 13,
            }}
          >
            Loading {relativePath}…
          </div>
        ) : error ? (
          <div
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 10,
              padding: 24,
              color: palette.danger,
              fontSize: 13,
            }}
          >
            <div>Could not read {relativePath}: {error}</div>
            <button type="button" onClick={() => void loadFromDisk()} style={buttonStyle}>
              <RefreshCw size={12} />
              Retry
            </button>
          </div>
        ) : file?.isImage && file.base64DataUrl ? (
          <div
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              minHeight: 0,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '6px 14px',
                borderBottom: `1px solid ${palette.border}`,
                background: palette.surface2,
                fontSize: 11.5,
                color: palette.muted,
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <ImageIcon size={13} />
                {file.mimeType} · {formatBytes(file.size)}
                {imageDims ? ` · ${imageDims.w} × ${imageDims.h}px` : ''}
              </span>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <button
                  type="button"
                  onClick={() =>
                    setImageZoom((z) => (z === 'fit' ? 0.75 : Math.max(0.25, +(z - 0.25).toFixed(2))))
                  }
                  style={buttonStyle}
                  aria-label="Zoom out"
                >
                  <ZoomOut size={12} />
                </button>
                <button
                  type="button"
                  onClick={() => setImageZoom('fit')}
                  style={{
                    ...buttonStyle,
                    background: imageZoom === 'fit' ? palette.surface : 'transparent',
                    color: imageZoom === 'fit' ? palette.text : palette.muted,
                  }}
                >
                  Fit
                </button>
                <button
                  type="button"
                  onClick={() => setImageZoom(1)}
                  style={{
                    ...buttonStyle,
                    background: imageZoom === 1 ? palette.surface : 'transparent',
                    color: imageZoom === 1 ? palette.text : palette.muted,
                  }}
                >
                  100%
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setImageZoom((z) => (z === 'fit' ? 1.25 : Math.min(4, +(z + 0.25).toFixed(2))))
                  }
                  style={buttonStyle}
                  aria-label="Zoom in"
                >
                  <ZoomIn size={12} />
                </button>
                {imageZoom !== 'fit' && (
                  <button type="button" onClick={() => setImageZoom('fit')} style={buttonStyle}>
                    <RotateCcw size={12} />
                    {Math.round(imageZoom * 100)}%
                  </button>
                )}
              </div>
            </div>
            <div
              style={{
                flex: 1,
                overflow: 'auto',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 24,
                backgroundImage: isDark
                  ? 'radial-gradient(rgba(255,255,255,0.06) 1px, transparent 1px)'
                  : 'radial-gradient(rgba(38,35,30,0.08) 1px, transparent 1px)',
                backgroundSize: '16px 16px',
              }}
            >
              <img
                src={file.base64DataUrl}
                alt={relativePath}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  setImageDims({ w: img.naturalWidth, h: img.naturalHeight });
                }}
                style={
                  imageZoom === 'fit'
                    ? { maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', borderRadius: 4 }
                    : {
                        width: imageDims ? `${Math.round(imageDims.w * imageZoom)}px` : undefined,
                        maxWidth: 'none',
                        borderRadius: 4,
                      }
                }
              />
            </div>
          </div>
        ) : file?.isBinary ? (
          <div
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 10,
              padding: 32,
              textAlign: 'center',
            }}
          >
            <div
              style={{
                padding: '18px 24px',
                borderRadius: 12,
                background: palette.surface,
                border: `1px solid ${palette.border}`,
                maxWidth: 420,
              }}
            >
              <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>
                Binary file preview unavailable
              </div>
              <div style={{ fontSize: 12.5, color: palette.muted, lineHeight: 1.5, marginBottom: 14 }}>
                <code style={{ fontFamily: 'ui-monospace, monospace' }}>{relativePath}</code> is a binary file (
                {file.mimeType}, {formatBytes(file.size)}, SHA {file.sha256.slice(0, 12)}) and cannot be edited
                as plain text.
              </div>
              <button
                type="button"
                onClick={() => void window.crew.revealInFinder(file.absolutePath)}
                style={{ ...buttonStyle, background: palette.surface2, color: palette.text }}
              >
                <FolderOpen size={13} />
                Reveal in Finder
              </button>
            </div>
          </div>
        ) : isMd && mdMode === 'preview' ? (
          <div
            style={{
              flex: 1,
              overflow: 'auto',
              padding: '28px 36px',
            }}
          >
            <style>{`
              .crew-md-preview > :first-child { margin-top: 0; }
              .crew-md-preview p { margin: 0 0 10px; }
              .crew-md-preview h1, .crew-md-preview h2, .crew-md-preview h3 { margin: 16px 0 8px; font-weight: 600; line-height: 1.3; }
              .crew-md-preview ul, .crew-md-preview ol { margin: 6px 0 10px; padding-left: 22px; }
              .crew-md-preview code { font-family: var(--font-mono); font-size: 0.9em; padding: 1px 5px; border-radius: 4px; background: var(--bg-elevated); border: 1px solid var(--border-subtle); }
              .crew-md-preview pre { margin: 10px 0; padding: 12px; border-radius: 6px; background: var(--bg-surface); border: 1px solid var(--border-subtle); overflow-x: auto; }
              .crew-md-preview pre code { padding: 0; border: none; background: transparent; }
              .crew-md-preview blockquote { margin: 8px 0; padding: 2px 12px; border-left: 3px solid var(--accent-border); color: var(--ink-secondary); }
              .crew-md-preview table { border-collapse: collapse; width: 100%; margin: 10px 0; }
              .crew-md-preview th, .crew-md-preview td { border: 1px solid var(--border-subtle); padding: 6px 9px; text-align: left; }
              .crew-md-preview th { background: var(--bg-surface); font-weight: 600; }
            `}</style>
            <article
              className="crew-markdown crew-md-preview"
              style={{
                maxWidth: 760,
                margin: '0 auto',
                fontSize: 14,
                lineHeight: 1.65,
                color: palette.text,
              }}
              dangerouslySetInnerHTML={{ __html: renderedMarkdownHtml }}
            />
          </div>
        ) : (
          /* Synchronized gutter + monospace editor */
          <div
            style={{
              flex: 1,
              display: 'flex',
              minHeight: 0,
              minWidth: 0,
              fontFamily:
                'ui-monospace, "SF Mono", Menlo, Monaco, "Cascadia Code", Consolas, monospace',
              fontSize: prefs.editorFontSize || 13,
              lineHeight: 1.55,
            }}
          >
            <div
              ref={gutterRef}
              aria-hidden="true"
              style={{
                width: Math.max(46, String(lineCount).length * 9 + 22),
                background: palette.gutterBg,
                borderRight: `1px solid ${palette.border}`,
                padding: '12px 10px 12px 6px',
                textAlign: 'right',
                color: palette.muted,
                overflow: 'hidden',
                userSelect: 'none',
                flexShrink: 0,
              }}
            >
              {lineNumbers.map((num) => (
                <div
                  key={num}
                  style={{
                    color: num === cursorPos.line ? palette.activeLineGutter : palette.muted,
                    fontWeight: num === cursorPos.line ? 600 : 400,
                  }}
                >
                  {num}
                </div>
              ))}
            </div>

            <textarea
              ref={textareaRef}
              aria-label={`Edit ${relativePath}`}
              value={content}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              onChange={(e) => {
                setContent(e.target.value);
                updateCursorFromTextarea(e.target);
              }}
              onScroll={(e) => {
                if (gutterRef.current) {
                  gutterRef.current.scrollTop = e.currentTarget.scrollTop;
                }
              }}
              onClick={(e) => updateCursorFromTextarea(e.currentTarget)}
              onKeyUp={(e) => updateCursorFromTextarea(e.currentTarget)}
              onKeyDown={(e) => {
                if (e.key === 'Tab') {
                  e.preventDefault();
                  const el = e.currentTarget;
                  const start = el.selectionStart;
                  const end = el.selectionEnd;
                  const nextVal = `${content.slice(0, start)}  ${content.slice(end)}`;
                  setContent(nextVal);
                  requestAnimationFrame(() => {
                    el.selectionStart = el.selectionEnd = start + 2;
                    updateCursorFromTextarea(el);
                  });
                }
              }}
              style={{
                flex: 1,
                minWidth: 0,
                height: '100%',
                resize: 'none',
                border: 'none',
                outline: 'none',
                padding: '12px 16px',
                margin: 0,
                background: 'transparent',
                color: palette.text,
                fontFamily: 'inherit',
                fontSize: 'inherit',
                lineHeight: 'inherit',
                whiteSpace: wordWrap ? 'pre-wrap' : 'pre',
                overflowWrap: wordWrap ? 'break-word' : 'normal',
                overflow: 'auto',
                tabSize: 2,
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
