import React, { useEffect, useRef, useState } from 'react';
import {
  Upload,
  Clipboard,
  Trash2,
  RotateCw,
  XCircle,
  QrCode,
  Lock,
  Sigma,
  AlertTriangle,
  FileImage,
  Copy,
  Languages,
  Camera,
  Pin,
} from 'lucide-react';
import { api } from '../../services/client';
import type {
  OrderedFragment,
  CaptureFragment,
  NormalizedImage,
  TraySessionAction,
} from '../../types/media';
import type { OcrConfig } from '../../types/ui';
import { isDesktopProduct } from '../../desktop/productShell';
import { ConfirmDialog, RankBadge, StatusBadge } from '../../components/ui';
import { QrModal } from './QrModal';
import { ImageTranslateOverlay } from './ImageTranslateOverlay';
import { markSelfCopiedText } from '../automation/useClipboardListener';

function createFragmentId(kind: 'frag' | 'frag-err' = 'frag'): string {
  return `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export function applyOcrPostProcessing(
  text: string,
  opts: {
    mergeParagraphs: boolean;
    removeLineBreaks: boolean;
    removeSpaces: boolean;
  },
): string {
  let next = text;
  if (opts.removeLineBreaks) {
    next = next.replace(/\r?\n+/g, ' ');
  } else if (opts.mergeParagraphs) {
    // 将同一段落内的单次折行合并为空格，同时保留空行分隔的自然段落边界。
    next = next.replace(/\r\n/g, '\n').replace(/([^\n])\n(?!\n)/g, '$1 ');
  }
  if (opts.removeSpaces) {
    next = next.replace(/[ \t]+/g, '');
  }
  return next;
}

export interface MultiImageCaptureSessionProps {
  fragments: OrderedFragment[];
  onFragmentsChange: (fragments: OrderedFragment[]) => void;
  onRecognize?: (fragment: CaptureFragment, confirmed?: boolean) => Promise<string>;
  formulaSupported?: boolean;
  selectedOcrConfig?: OcrConfig;
  onSendToTranslate?: (combinedText: string) => void;
  onContinuousCapture?: () => void;
  onClose?: () => void;
  lockedRegion?: {
    monitorId?: number;
    x: number;
    y: number;
    width: number;
    height: number;
  };
  onRerecognizeLockedRegion?: (region: {
    monitorId?: number;
    x: number;
    y: number;
    width: number;
    height: number;
  }) => Promise<void>;
  pendingAction?: TraySessionAction | null;
  onActionConsumed?: (ticket: number) => void;
  onRequestNativePick?: () => Promise<void>;
  onRequestClipboardImport?: () => Promise<void>;
}

export const MultiImageCaptureSession: React.FC<MultiImageCaptureSessionProps> = ({
  fragments,
  onFragmentsChange,
  onRecognize,
  formulaSupported = false,
  selectedOcrConfig,
  onSendToTranslate,
  onContinuousCapture,
  onClose,
  lockedRegion,
  onRerecognizeLockedRegion,
  pendingAction,
  onActionConsumed,
  onRequestNativePick,
  onRequestClipboardImport,
}) => {
  const [isFormulaMode, setIsFormulaMode] = useState(false);
  const [confirmQueue, setConfirmQueue] = useState<OrderedFragment[]>([]);
  const [qrValues, setQrValues] = useState<string[] | null>(null);
  const [showImageOverlay, setShowImageOverlay] = useState(false);
  const [platformNotice, setPlatformNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const latestFragmentsRef = useRef(fragments);
  useEffect(() => {
    latestFragmentsRef.current = fragments;
  }, [fragments]);

  const runAttemptsRef = useRef<Map<string, number>>(new Map());
  const isUnmountedRef = useRef<boolean>(false);

  useEffect(() => {
    isUnmountedRef.current = false;
    const attempts = runAttemptsRef.current;
    return () => {
      isUnmountedRef.current = true;
      for (const fragment of latestFragmentsRef.current) {
        if (fragment.sessionId && fragment.requestId && fragment.status !== 'done') {
          void api
            .cancelSingleOcr({
              sessionId: fragment.sessionId,
              requestId: fragment.requestId,
              runId: fragment.runId ?? attempts.get(fragment.id) ?? 1,
            })
            .catch(() => {});
        }
      }
    };
  }, []);

  const isRemoteOcr = Boolean(selectedOcrConfig?.type && selectedOcrConfig.type !== 'local-native');

  const updateFragments = (updater: (prev: OrderedFragment[]) => OrderedFragment[]) => {
    const next = updater(latestFragmentsRef.current);
    latestFragmentsRef.current = next;
    onFragmentsChange(next);
    return next;
  };

  const updateFragment = (id: string, patch: Partial<OrderedFragment>) => {
    updateFragments((prev) => prev.map((f) => (f.id === id ? { ...f, ...patch } : f)));
  };

  const discardPreparedTask = (task: { sessionId: number; requestId: number }) => {
    void api
      .cancelSingleOcr({ sessionId: task.sessionId, requestId: task.requestId, runId: 1 })
      .catch(() => {});
  };

  // Process and append an incoming single image (e.g. from clipboard or screen capture)
  const handleAddImage = async (
    dataUrl: string,
    region?: { x: number; y: number; width: number; height: number; monitorId?: number },
  ) => {
    const newId = createFragmentId();
    const preparation = 1;
    runAttemptsRef.current.set(newId, preparation);
    const placeholder: OrderedFragment = {
      id: newId,
      imageDataUrl: dataUrl,
      text: '',
      status: 'pending',
      revision: 1,
      region,
    };
    updateFragments((prev) => [...prev, placeholder]);

    let prepared: { sessionId: number; requestId: number } | undefined;
    try {
      const taskInfo = await api.prepareImportOcrTask(selectedOcrConfig?.id);
      prepared = taskInfo;
      if (isUnmountedRef.current || runAttemptsRef.current.get(newId) !== preparation) {
        discardPreparedTask(taskInfo);
        return;
      }
      const current = latestFragmentsRef.current.find((f) => f.id === newId);
      if (!current || current.status === 'canceled') {
        discardPreparedTask(taskInfo);
        return;
      }

      const normalized = await api.normalizeImportImage(dataUrl);
      if (isUnmountedRef.current || runAttemptsRef.current.get(newId) !== preparation) {
        discardPreparedTask(taskInfo);
        return;
      }
      const stillValid = latestFragmentsRef.current.find((f) => f.id === newId);
      if (!stillValid || stillValid.status === 'canceled') {
        discardPreparedTask(taskInfo);
        return;
      }

      const readyFrag: OrderedFragment = {
        ...placeholder,
        imageDataUrl: normalized.imageDataUrl,
        width: region?.width ?? normalized.width,
        height: region?.height ?? normalized.height,
        sessionId: taskInfo.sessionId,
        requestId: taskInfo.requestId,
        instanceId: taskInfo.instanceId,
        provider: taskInfo.provider,
        configRevision: taskInfo.configRevision,
        safeEndpoint: taskInfo.safeEndpoint,
      };
      updateFragment(newId, readyFrag);

      const isRemote = Boolean(
        readyFrag.provider ? readyFrag.provider !== 'local-native' : isRemoteOcr,
      );
      if (isRemote) {
        setConfirmQueue((prev) => [...prev, readyFrag]);
      } else {
        void executeOcr(readyFrag, false);
      }
    } catch (e) {
      if (prepared) discardPreparedTask(prepared);
      if (isUnmountedRef.current || runAttemptsRef.current.get(newId) !== preparation) return;
      const current = latestFragmentsRef.current.find((f) => f.id === newId);
      if (!current || current.status === 'canceled') return;
      updateFragment(newId, {
        status: 'error',
        error: e instanceof Error ? e.message : '准备 OCR 任务快照失败',
      });
    }
  };

  const executeOcr = async (frag: OrderedFragment, confirmed: boolean = false) => {
    const current = latestFragmentsRef.current.find((item) => item.id === frag.id);
    if (!current || current.status === 'canceled' || current.requestId !== frag.requestId) return;
    // Check formula mode capability: reject if unsupported
    if (isFormulaMode && !formulaSupported) {
      updateFragment(frag.id, {
        status: 'error',
        error: '未配置专用公式识别',
      });
      return;
    }

    if (!onRecognize) {
      updateFragment(frag.id, {
        status: 'error',
        error: '当前没有可用的识别入口',
      });
      return;
    }

    const currentRev = frag.revision;
    const initialText = frag.text;
    const currentRunId = (runAttemptsRef.current.get(frag.id) ?? 0) + 1;
    runAttemptsRef.current.set(frag.id, currentRunId);

    const recognizingFrag: OrderedFragment = {
      ...frag,
      status: 'recognizing',
      error: undefined,
      runId: currentRunId,
      intent: isFormulaMode ? 'formula' : 'ocr',
      confirmUpload: confirmed,
    };
    updateFragment(frag.id, {
      status: 'recognizing',
      error: undefined,
      runId: currentRunId,
      intent: isFormulaMode ? 'formula' : 'ocr',
      confirmUpload: confirmed,
    });

    try {
      const recognized = await onRecognize(recognizingFrag, confirmed);

      if (isUnmountedRef.current) return;
      if (runAttemptsRef.current.get(frag.id) !== currentRunId) {
        return;
      }

      const latest = latestFragmentsRef.current.find((f) => f.id === frag.id);
      if (!latest || latest.status !== 'recognizing') {
        return;
      }

      // Out-of-order race protection: check if revision has advanced or user edited text
      if (latest.revision > currentRev || latest.text !== initialText) {
        updateFragment(frag.id, {
          status: 'done',
        });
        return;
      }

      updateFragment(frag.id, {
        status: 'done',
        text: recognized,
      });
    } catch (e) {
      if (isUnmountedRef.current) return;
      if (runAttemptsRef.current.get(frag.id) !== currentRunId) {
        return;
      }
      const latest = latestFragmentsRef.current.find((f) => f.id === frag.id);
      if (!latest || latest.status !== 'recognizing') {
        return;
      }
      if (latest.revision > currentRev || latest.text !== initialText) {
        updateFragment(frag.id, {
          status: 'done',
        });
        return;
      }
      updateFragment(frag.id, {
        status: 'error',
        error: e instanceof Error ? e.message : '识别失败，请点击重试',
      });
    }
  };

  const handleDelete = (id: string) => {
    const frag = latestFragmentsRef.current.find((f) => f.id === id);
    const runId = runAttemptsRef.current.get(id) ?? 1;
    runAttemptsRef.current.set(id, runId + 1);
    if (frag?.sessionId && frag?.requestId) {
      api
        .cancelSingleOcr({
          sessionId: frag.sessionId,
          requestId: frag.requestId,
          runId,
        })
        .catch(() => {});
    }
    setConfirmQueue((prev) => prev.filter((item) => item.id !== id));
    updateFragments((prev) => prev.filter((f) => f.id !== id));
  };

  const handleRetry = async (frag: OrderedFragment) => {
    const fragId = frag.id;
    if (isFormulaMode && !formulaSupported) {
      updateFragment(fragId, { status: 'error', error: '未配置专用公式识别' });
      return;
    }
    const preparation = (runAttemptsRef.current.get(fragId) ?? 0) + 1;
    runAttemptsRef.current.set(fragId, preparation);
    updateFragment(fragId, { status: 'pending', error: undefined });
    try {
      const taskInfo = await api.prepareImportOcrTask(frag.instanceId || selectedOcrConfig?.id);
      if (isUnmountedRef.current || runAttemptsRef.current.get(fragId) !== preparation) {
        discardPreparedTask(taskInfo);
        return;
      }
      const current = latestFragmentsRef.current.find((f) => f.id === fragId);
      if (!current || current.status === 'canceled') {
        discardPreparedTask(taskInfo);
        return;
      }

      const freshFrag: OrderedFragment = {
        ...current,
        status: 'pending',
        error: undefined,
        sessionId: taskInfo.sessionId,
        requestId: taskInfo.requestId,
        instanceId: taskInfo.instanceId,
        provider: taskInfo.provider,
        configRevision: taskInfo.configRevision,
        safeEndpoint: taskInfo.safeEndpoint,
      };
      updateFragment(fragId, freshFrag);

      const isRemote = Boolean(
        freshFrag.provider ? freshFrag.provider !== 'local-native' : isRemoteOcr,
      );
      if (isRemote) {
        setConfirmQueue((prev) => [...prev.filter((f) => f.id !== fragId), freshFrag]);
      } else {
        void executeOcr(freshFrag, false);
      }
    } catch (e) {
      if (isUnmountedRef.current || runAttemptsRef.current.get(fragId) !== preparation) return;
      const current = latestFragmentsRef.current.find((f) => f.id === fragId);
      if (!current || current.status === 'canceled') return;
      updateFragment(fragId, {
        status: 'error',
        error: e instanceof Error ? e.message : '重新准备 OCR 任务快照失败',
      });
    }
  };

  const handleCancel = (id: string) => {
    const frag = latestFragmentsRef.current.find((f) => f.id === id);
    const runId = runAttemptsRef.current.get(id) ?? 1;
    runAttemptsRef.current.set(id, runId + 1);
    if (frag?.sessionId && frag?.requestId) {
      api
        .cancelSingleOcr({
          sessionId: frag.sessionId,
          requestId: frag.requestId,
          runId,
        })
        .catch(() => {});
    }
    setConfirmQueue((prev) => prev.filter((item) => item.id !== id));
    updateFragment(id, { status: 'canceled', error: '已取消本次识别' });
  };

  // Re-recognize locked area: checks actual physical selection coordinates and re-captures anew
  const handleRerecognizeLockedRegion = async () => {
    const target =
      lockedRegion ??
      [...latestFragmentsRef.current]
        .reverse()
        .find((f) => f.region && f.region.width > 0 && f.region.height > 0)?.region;

    if (!target || !target.width || !target.height) {
      setPlatformNotice('当前片段为外部导入图片或缺少屏幕选区物理坐标，无法锁定屏幕区域重新采集。');
      return;
    }

    if (onRerecognizeLockedRegion) {
      try {
        await onRerecognizeLockedRegion(target);
      } catch (e) {
        setPlatformNotice(e instanceof Error ? e.message : '重新截取指定屏幕区域失败');
      }
      return;
    }

    try {
      const result = await api.captureScreenRegion({
        monitorId: target.monitorId,
        x: target.x,
        y: target.y,
        width: target.width,
        height: target.height,
      });
      if (isUnmountedRef.current) return;
      await handleAddImage(result.dataUrl, target);
    } catch (e) {
      if (isUnmountedRef.current) return;
      setPlatformNotice(`重新截取指定屏幕区域失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Multi-file batch processing with pre-reserved order positions
  const handleProcessFiles = async (fileList: File[]) => {
    const MAX_FILE_SIZE = 20 * 1024 * 1024;
    const placeholders: OrderedFragment[] = fileList.map(() => ({
      id: createFragmentId(),
      imageDataUrl: '',
      text: '',
      status: 'pending',
      revision: 1,
    }));

    for (const fragment of placeholders) runAttemptsRef.current.set(fragment.id, 1);
    updateFragments((prev) => [...prev, ...placeholders]);

    for (let i = 0; i < fileList.length; i++) {
      const file = fileList[i]!;
      const placeholder = placeholders[i]!;
      const fragId = placeholder.id;
      const preparation = 1;

      if (file.size > MAX_FILE_SIZE) {
        updateFragment(fragId, {
          status: 'error',
          error: `文件超过 20MB 大小限制 (${(file.size / 1024 / 1024).toFixed(1)}MB)`,
        });
        continue;
      }

      const dataUrl = await new Promise<string | null>((resolve) => {
        const reader = new FileReader();
        reader.onload = (e) => {
          if (typeof e.target?.result === 'string') resolve(e.target.result);
          else resolve(null);
        };
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(file);
      });

      if (isUnmountedRef.current) return;
      if (runAttemptsRef.current.get(fragId) !== preparation) continue;
      const fragAfterRead = latestFragmentsRef.current.find((f) => f.id === fragId);
      if (!fragAfterRead || fragAfterRead.status === 'canceled') continue;

      if (!dataUrl) {
        updateFragment(fragId, { status: 'error', error: '读取文件失败' });
        continue;
      }

      updateFragment(fragId, { imageDataUrl: dataUrl });

      let taskInfo: {
        sessionId: number;
        requestId: number;
        instanceId: string;
        provider?: string;
        configRevision: string;
        safeEndpoint: string;
      };
      try {
        taskInfo = await api.prepareImportOcrTask(selectedOcrConfig?.id);
      } catch (e) {
        if (isUnmountedRef.current) return;
        const current = latestFragmentsRef.current.find((f) => f.id === fragId);
        if (!current || current.status === 'canceled') continue;
        updateFragment(fragId, {
          imageDataUrl: dataUrl,
          status: 'error',
          error: e instanceof Error ? e.message : '准备 OCR 任务快照失败',
        });
        continue;
      }

      if (isUnmountedRef.current || runAttemptsRef.current.get(fragId) !== preparation) {
        discardPreparedTask(taskInfo);
        continue;
      }
      const fragAfterPrepare = latestFragmentsRef.current.find((f) => f.id === fragId);
      if (!fragAfterPrepare || fragAfterPrepare.status === 'canceled') {
        discardPreparedTask(taskInfo);
        continue;
      }

      let normalized: { imageDataUrl: string; width: number; height: number };
      try {
        normalized = await api.normalizeImportImage(dataUrl);
      } catch {
        discardPreparedTask(taskInfo);
        if (isUnmountedRef.current || runAttemptsRef.current.get(fragId) !== preparation) continue;
        const current = latestFragmentsRef.current.find((f) => f.id === fragId);
        if (!current || current.status === 'canceled') continue;
        updateFragment(fragId, {
          imageDataUrl: dataUrl,
          status: 'error',
          error: '图片损坏或超出大小限制 (上限 20MB / 40MP)',
        });
        continue;
      }

      if (isUnmountedRef.current || runAttemptsRef.current.get(fragId) !== preparation) {
        discardPreparedTask(taskInfo);
        continue;
      }
      const fragAfterNormalize = latestFragmentsRef.current.find((f) => f.id === fragId);
      if (!fragAfterNormalize || fragAfterNormalize.status === 'canceled') {
        discardPreparedTask(taskInfo);
        continue;
      }

      const readyFrag: OrderedFragment = {
        ...fragAfterNormalize,
        imageDataUrl: normalized.imageDataUrl,
        width: normalized.width,
        height: normalized.height,
        sessionId: taskInfo.sessionId,
        requestId: taskInfo.requestId,
        instanceId: taskInfo.instanceId,
        provider: taskInfo.provider,
        configRevision: taskInfo.configRevision,
        safeEndpoint: taskInfo.safeEndpoint,
      };

      updateFragment(fragId, readyFrag);

      const isRemote = Boolean(
        readyFrag.provider ? readyFrag.provider !== 'local-native' : isRemoteOcr,
      );
      if (isRemote) {
        setConfirmQueue((prev) => {
          if (prev.some((p) => p.id === fragId)) return prev;
          return [...prev, readyFrag];
        });
      } else {
        void executeOcr(readyFrag, false);
      }
    }
  };

  // Process normalized images from native file picker
  const handleProcessNormalizedImages = async (
    images: NormalizedImage[],
    isValid: () => boolean = () => true,
  ) => {
    if (isUnmountedRef.current || !isValid() || images.length === 0) return;
    const placeholders: OrderedFragment[] = images.map(() => ({
      id: createFragmentId(),
      imageDataUrl: '',
      text: '',
      status: 'pending',
      revision: 1,
    }));

    const unpreparedIds = new Set(placeholders.map((fragment) => fragment.id));
    const discardUnprepared = () => {
      if (isUnmountedRef.current) return;
      updateFragments((items) =>
        items.flatMap((item) => {
          if (!unpreparedIds.has(item.id)) return [item];
          return item.text ? [{ ...item, status: 'canceled' as const }] : [];
        }),
      );
      for (const id of unpreparedIds) runAttemptsRef.current.delete(id);
      unpreparedIds.clear();
    };
    for (const fragment of placeholders) runAttemptsRef.current.set(fragment.id, 1);
    updateFragments((prev) => [...prev, ...placeholders]);

    for (let i = 0; i < images.length; i++) {
      if (isUnmountedRef.current || !isValid()) {
        discardUnprepared();
        return;
      }
      const img = images[i]!;
      const placeholder = placeholders[i]!;
      const fragId = placeholder.id;
      const preparation = 1;

      updateFragment(fragId, {
        imageDataUrl: img.imageDataUrl,
        width: img.width,
        height: img.height,
      });

      let taskInfo: {
        sessionId: number;
        requestId: number;
        instanceId: string;
        provider?: string;
        configRevision: string;
        safeEndpoint: string;
      };
      try {
        taskInfo = await api.prepareImportOcrTask(selectedOcrConfig?.id);
      } catch (e) {
        if (isUnmountedRef.current || !isValid()) {
          discardUnprepared();
          return;
        }
        unpreparedIds.delete(fragId);
        const current = latestFragmentsRef.current.find((f) => f.id === fragId);
        if (!current || current.status === 'canceled') continue;
        updateFragment(fragId, {
          imageDataUrl: img.imageDataUrl,
          status: 'error',
          error: e instanceof Error ? e.message : '准备 OCR 任务快照失败',
        });
        continue;
      }

      if (
        isUnmountedRef.current ||
        !isValid() ||
        runAttemptsRef.current.get(fragId) !== preparation
      ) {
        discardPreparedTask(taskInfo);
        if (!isValid() || isUnmountedRef.current) {
          discardUnprepared();
          return;
        }
        unpreparedIds.delete(fragId);
        continue;
      }
      unpreparedIds.delete(fragId);
      const fragAfterPrepare = latestFragmentsRef.current.find((f) => f.id === fragId);
      if (!fragAfterPrepare || fragAfterPrepare.status === 'canceled') {
        discardPreparedTask(taskInfo);
        continue;
      }

      const readyFrag: OrderedFragment = {
        ...fragAfterPrepare,
        imageDataUrl: img.imageDataUrl,
        width: img.width,
        height: img.height,
        sessionId: taskInfo.sessionId,
        requestId: taskInfo.requestId,
        instanceId: taskInfo.instanceId,
        provider: taskInfo.provider,
        configRevision: taskInfo.configRevision,
        safeEndpoint: taskInfo.safeEndpoint,
      };

      updateFragment(fragId, readyFrag);

      const isRemote = Boolean(
        readyFrag.provider ? readyFrag.provider !== 'local-native' : isRemoteOcr,
      );
      if (isRemote) {
        setConfirmQueue((prev) => {
          if (prev.some((p) => p.id === fragId)) return prev;
          return [...prev, readyFrag];
        });
      } else {
        void executeOcr(readyFrag, false);
      }
    }
  };

  const nativePickerBusyRef = useRef(false);
  const handleNativePick = async () => {
    if (nativePickerBusyRef.current) return;
    nativePickerBusyRef.current = true;
    try {
      if (onRequestNativePick) {
        await onRequestNativePick();
        return;
      }
      const images = await api.pickImportImages();
      if (isUnmountedRef.current || !images || images.length === 0) {
        return;
      }
      await handleProcessNormalizedImages(images);
    } catch (e) {
      if (isUnmountedRef.current) return;
      setPlatformNotice(e instanceof Error ? e.message : '选择图片失败');
    } finally {
      nativePickerBusyRef.current = false;
    }
  };

  const clipboardImportBusyRef = useRef(false);
  const handleClipboardImport = async () => {
    if (clipboardImportBusyRef.current) return;
    clipboardImportBusyRef.current = true;
    try {
      if (onRequestClipboardImport) {
        await onRequestClipboardImport();
        return;
      }
      const img = await api.readClipboardImage();
      if (isUnmountedRef.current) return;
      if (img?.imageDataUrl) {
        await handleAddImage(img.imageDataUrl);
      } else {
        setPlatformNotice('剪贴板中没有图片');
      }
    } catch (e) {
      if (!isUnmountedRef.current)
        setPlatformNotice(e instanceof Error ? e.message : '读取剪贴板图片失败');
    } finally {
      clipboardImportBusyRef.current = false;
    }
  };

  const sessionActionHandlersRef = useRef({
    handleProcessNormalizedImages,
    handleNativePick,
    handleClipboardImport,
  });
  useEffect(() => {
    sessionActionHandlersRef.current = {
      handleProcessNormalizedImages,
      handleNativePick,
      handleClipboardImport,
    };
  });
  const lastHandledTicketRef = useRef<number>(0);
  useEffect(() => {
    if (!pendingAction || pendingAction.ticket <= lastHandledTicketRef.current) return;
    lastHandledTicketRef.current = pendingAction.ticket;
    const action = pendingAction;
    const ticket = action.ticket;

    queueMicrotask(() => {
      if (isUnmountedRef.current || action.isValid?.() === false) {
        onActionConsumed?.(ticket);
        return;
      }
      if (action.type === 'import-images' && action.images) {
        void sessionActionHandlersRef.current
          .handleProcessNormalizedImages(action.images, action.isValid)
          .finally(() => {
            onActionConsumed?.(ticket);
          });
      } else if (action.type === 'pick-images') {
        void sessionActionHandlersRef.current.handleNativePick().finally(() => {
          onActionConsumed?.(ticket);
        });
      } else if (action.type === 'clipboard-ocr') {
        void sessionActionHandlersRef.current.handleClipboardImport().finally(() => {
          onActionConsumed?.(ticket);
        });
      } else {
        onActionConsumed?.(ticket);
      }
    });
  }, [pendingAction, onActionConsumed]);

  // 1. File picker import with pre-FileReader size check
  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const fileList: File[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (file) fileList.push(file);
    }
    void handleProcessFiles(fileList);
    e.target.value = '';
  };

  // 3. Drag and Drop with pre-FileReader size check
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const files = e.dataTransfer.files;
    if (files && files.length > 0) {
      const fileList: File[] = [];
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (
          file &&
          (file.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|gif|svg)$/i.test(file.name))
        ) {
          fileList.push(file);
        }
      }
      if (fileList.length > 0) {
        void handleProcessFiles(fileList);
      }
    }
  };

  const handleQrRecognize = async (frag: OrderedFragment) => {
    try {
      const res = await api.recognizeQr(frag.imageDataUrl);
      setQrValues(res.values || []);
    } catch {
      setQrValues([]);
    }
  };

  const [selectedFragmentId, setSelectedFragmentId] = useState<string | null>(null);
  const [mergeParagraphs, setMergeParagraphs] = useState(false);
  const [removeLineBreaks, setRemoveLineBreaks] = useState(false);
  const [removeSpaces, setRemoveSpaces] = useState(false);
  const activeFragment = fragments.find((f) => f.id === selectedFragmentId) ?? fragments[0] ?? null;

  const rawCombinedText = fragments
    .map((f) => f.text.trim())
    .filter(Boolean)
    .join('\n\n');
  const combinedText = applyOcrPostProcessing(rawCombinedText, {
    mergeParagraphs,
    removeLineBreaks,
    removeSpaces,
  });

  return (
    <div
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
      className="flex flex-col gap-3 rounded-xl border border-hairline bg-surface p-3.5 shadow-2xs"
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={handleFileInput}
      />

      {/* Header & Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline pb-2.5">
        <div className="flex items-center gap-2">
          <FileImage className="h-4 w-4 text-accent" />
          <span className="text-xs font-semibold text-ink">
            批量与连续 OCR 片段 ({fragments.length})
          </span>
          <StatusBadge
            tone={
              !selectedOcrConfig || selectedOcrConfig.type === 'local-native' ? 'local' : 'cloud'
            }
          >
            {!selectedOcrConfig || selectedOcrConfig.type === 'local-native'
              ? '本机离线'
              : '云端确认'}
          </StatusBadge>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Formula mode toggle */}
          <button
            type="button"
            onClick={() => setIsFormulaMode(!isFormulaMode)}
            title={isFormulaMode ? '已开启公式/LaTeX识别' : '切换为公式/LaTeX识别'}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors ${
              isFormulaMode
                ? 'bg-accent-soft text-accent-ink'
                : 'text-ink-secondary hover:bg-subtle hover:text-ink'
            }`}
          >
            <Sigma className="h-3 w-3" />
            公式/LaTeX
          </button>

          {/* Locked region button */}
          <button
            type="button"
            onClick={handleRerecognizeLockedRegion}
            title="锁定区域再次识别"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-ink-secondary hover:bg-subtle hover:text-ink"
          >
            <Lock className="h-3 w-3" />
            锁定区域重识
          </button>

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="关闭片段识别"
              className="rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
            >
              <XCircle className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Input Methods Toolbar */}
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-hairline bg-surface-2 p-2 text-xs">
        <button
          type="button"
          onClick={() => {
            if (isDesktopProduct()) {
              void handleNativePick();
            } else {
              fileInputRef.current?.click();
            }
          }}
          className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-surface px-2.5 py-1 text-xs font-medium text-ink shadow-2xs hover:bg-subtle"
        >
          <Upload className="h-3.5 w-3.5 text-accent" />
          选择图片文件
        </button>

        <button
          type="button"
          onClick={handleClipboardImport}
          className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-surface px-2.5 py-1 text-xs font-medium text-ink shadow-2xs hover:bg-subtle"
        >
          <Clipboard className="h-3.5 w-3.5 text-accent" />
          读取剪贴板图片
        </button>

        {onContinuousCapture && (
          <button
            type="button"
            onClick={onContinuousCapture}
            className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-surface px-2.5 py-1 text-xs font-medium text-ink shadow-2xs hover:bg-subtle"
          >
            <Camera className="h-3.5 w-3.5 text-accent" />
            连续截图追加
          </button>
        )}

        <span className="text-[11px] text-ink-muted">或直接将图片拖拽至此区域</span>
      </div>

      {platformNotice && (
        <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-soft p-2 text-xs text-warning">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="flex-1 leading-relaxed">{platformNotice}</div>
          <button
            type="button"
            onClick={() => setPlatformNotice(null)}
            className="opacity-80 hover:opacity-100"
          >
            <XCircle className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 3-Column / Stacked Responsive Studio Body */}
      <div className="atelier-ocr-studio grid gap-3 min-[960px]:grid-cols-[230px_minmax(0,1fr)_320px]">
        {/* Left Rail: Filmstrip Thumbnail List */}
        <div className="atelier-ocr-filmstrip flex max-h-72 flex-col gap-2 overflow-y-auto pr-0.5 min-[960px]:max-h-96">
          {fragments.length === 0 ? (
            <div className="rounded-lg border border-dashed border-hairline bg-surface-2 py-8 text-center text-xs text-ink-muted">
              暂无图片片段。支持通过文件、剪贴板导入或连续截图追加。
            </div>
          ) : (
            fragments.map((frag, index) => (
              <div
                key={frag.id}
                onClick={() => setSelectedFragmentId(frag.id)}
                className={`flex flex-col gap-2 rounded-lg border p-2.5 text-xs transition-colors ${
                  activeFragment?.id === frag.id
                    ? 'border-accent/40 bg-surface-2'
                    : 'border-hairline bg-surface-2/60'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <RankBadge rank={index + 1} isPreferred={index === 0} />
                    {frag.imageDataUrl && (
                      <img
                        src={frag.imageDataUrl}
                        alt="Thumbnail"
                        className="h-7 w-10 rounded border border-hairline object-cover"
                      />
                    )}
                    <span className="text-[11px] font-medium text-ink-secondary">
                      {frag.status === 'recognizing'
                        ? '识别中...'
                        : frag.status === 'done'
                          ? '识别完成'
                          : frag.status === 'error'
                            ? '识别异常'
                            : frag.status === 'canceled'
                              ? '已取消'
                              : '待确认/待处理'}
                    </span>
                  </div>

                  <div className="flex items-center gap-1">
                    {/* Recognize QR button */}
                    <button
                      type="button"
                      onClick={() => handleQrRecognize(frag)}
                      title="识别此图二维码"
                      className="rounded p-1 text-ink-muted hover:bg-subtle hover:text-ink"
                    >
                      <QrCode className="h-3.5 w-3.5" />
                    </button>

                    {/* Retry button */}
                    {(frag.status === 'error' || frag.status === 'canceled') && (
                      <button
                        type="button"
                        onClick={() => handleRetry(frag)}
                        title="重试此片段"
                        className="rounded p-1 text-accent hover:bg-accent-soft"
                      >
                        <RotateCw className="h-3.5 w-3.5" />
                      </button>
                    )}

                    {/* Cancel button if recognizing */}
                    {(frag.status === 'recognizing' || frag.status === 'pending') && (
                      <button
                        type="button"
                        onClick={() => handleCancel(frag.id)}
                        title="取消此片段"
                        className="rounded p-1 text-danger hover:bg-danger-soft"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                      </button>
                    )}

                    {/* Delete button */}
                    <button
                      type="button"
                      onClick={() => handleDelete(frag.id)}
                      title="删除片段"
                      className="rounded p-1 text-ink-muted hover:bg-danger-soft hover:text-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {(frag.status === 'error' || frag.status === 'canceled') && frag.error && (
                  <div className="text-xs text-danger">{frag.error}</div>
                )}

                {/* Editable Fragment Text with race protection */}
                <textarea
                  value={frag.text}
                  onChange={(e) => {
                    updateFragment(frag.id, {
                      text: e.target.value,
                      revision: frag.revision + 1,
                    });
                  }}
                  placeholder={
                    frag.status === 'recognizing'
                      ? '正在识别提取文字...'
                      : '识别结果（可直接在此修改编辑，晚到的识别结果不会覆盖手工编辑）'
                  }
                  rows={2}
                  className="w-full resize-y rounded-md border border-hairline bg-surface p-2 text-xs leading-relaxed text-ink outline-none focus:border-accent"
                />
              </div>
            ))
          )}
        </div>

        {/* Center Dark Review Canvas for Selected Fragment */}
        {activeFragment?.imageDataUrl ? (
          <div
            data-on-dark-surface=""
            className="flex flex-col gap-2 rounded-xl border border-hairline bg-canvas p-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-secondary">
              <span className="font-mono tabular-nums">
                当前预览：第 {fragments.findIndex((f) => f.id === activeFragment.id) + 1} 张切片
                {activeFragment.width && activeFragment.height
                  ? ` · ${activeFragment.width} × ${activeFragment.height} px`
                  : ''}
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setShowImageOverlay((prev) => !prev)}
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    showImageOverlay
                      ? 'bg-accent text-accent-fg'
                      : 'text-ink-secondary hover:bg-surface hover:text-ink'
                  }`}
                >
                  <Languages className="h-3 w-3" />
                  原图覆盖译文
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (!activeFragment.imageDataUrl) return;
                    void api
                      .openPinnedImage({
                        originalDataUrl: activeFragment.imageDataUrl,
                        translatedText: '',
                        sourceText: activeFragment.text || '',
                        width: activeFragment.width || 640,
                        height: activeFragment.height || 480,
                      })
                      .catch((err) => {
                        setPlatformNotice(err instanceof Error ? err.message : '贴图置顶失败');
                      });
                  }}
                  className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-surface hover:text-ink"
                >
                  <Pin className="h-3 w-3" />
                  贴图置顶
                </button>
                <button
                  type="button"
                  onClick={() => handleQrRecognize(activeFragment)}
                  className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-surface hover:text-ink"
                >
                  <QrCode className="h-3 w-3" />
                  解析二维码
                </button>
              </div>
            </div>
            {showImageOverlay ? (
              <ImageTranslateOverlay
                key={activeFragment.id}
                imageDataUrl={activeFragment.imageDataUrl}
                onClose={() => setShowImageOverlay(false)}
              />
            ) : null}
            {qrValues && qrValues.length > 0 ? (
              <div
                data-testid="ocr-inline-qr-banner"
                className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-surface px-2.5 py-1.5 text-[11px] text-ink"
              >
                <span className="truncate font-mono">已解析二维码：{qrValues.join(' | ')}</span>
                <button
                  type="button"
                  onClick={() => {
                    const joined = qrValues.join('\n');
                    markSelfCopiedText(joined);
                    void api.writeClipboardText(joined).catch(() => {});
                  }}
                  className="shrink-0 rounded bg-accent px-2 py-0.5 font-semibold text-accent-fg"
                >
                  复制二维码
                </button>
              </div>
            ) : null}
            <div className="flex max-h-48 min-h-28 flex-1 items-center justify-center overflow-hidden rounded-lg bg-surface-2 p-2">
              <img
                src={activeFragment.imageDataUrl}
                alt={`片段 ${fragments.findIndex((f) => f.id === activeFragment.id) + 1} 预览`}
                className="max-h-44 max-w-full rounded object-contain"
              />
            </div>
          </div>
        ) : (
          <div
            data-on-dark-surface=""
            className="hidden min-[960px]:flex items-center justify-center rounded-xl border border-hairline bg-canvas p-4 text-xs text-ink-muted"
          >
            选择或导入图片切片以在此审阅原图
          </div>
        )}

        {/* Right Column: Live Post-Processing Controls & Combined Text Editor */}
        <div className="flex flex-col gap-2 rounded-xl border border-hairline bg-surface-2 p-2.5">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-[11px] font-semibold text-ink-secondary">文本后处理</span>
            <div className="flex flex-wrap items-center gap-1">
              {(
                [
                  ['mergeParagraphs', '合并段落', mergeParagraphs, setMergeParagraphs],
                  ['removeLineBreaks', '去除换行', removeLineBreaks, setRemoveLineBreaks],
                  ['removeSpaces', '去除空格', removeSpaces, setRemoveSpaces],
                ] as const
              ).map(([key, label, active, setter]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setter((prev) => !prev)}
                  className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    active
                      ? 'border-accent/40 bg-accent text-accent-fg'
                      : 'border-hairline bg-surface text-ink-secondary hover:bg-subtle hover:text-ink'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div
            data-testid="ocr-combined-preview"
            className="min-h-20 flex-1 overflow-y-auto whitespace-pre-wrap rounded-lg border border-hairline bg-surface p-2.5 text-xs leading-relaxed text-ink"
          >
            {combinedText || (
              <span className="text-ink-muted">识别并校对文本后，将在此按合并规则实时汇总。</span>
            )}
          </div>
        </div>
      </div>

      {/* Footer action bar */}
      {fragments.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline bg-surface pt-2.5 text-xs">
          <span className="font-mono text-ink-secondary tabular-nums">
            总提取字数: {combinedText.length} 字
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                markSelfCopiedText(combinedText);
                api.writeClipboardText(combinedText).catch(() => {});
              }}
              disabled={!combinedText}
              className="inline-flex items-center gap-1 rounded-lg border border-hairline bg-subtle px-2.5 py-1.5 text-ink hover:bg-surface-2 disabled:opacity-50"
            >
              <Copy className="h-3.5 w-3.5" />
              复制合并文本
            </button>

            {onSendToTranslate && (
              <button
                type="button"
                onClick={() => onSendToTranslate(combinedText)}
                disabled={!combinedText}
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50"
              >
                <Languages className="h-3.5 w-3.5" />
                送至翻译
              </button>
            )}
          </div>
        </div>
      )}

      {/* Cloud OCR upload confirmation dialog queue */}
      <ConfirmDialog
        isOpen={confirmQueue.length > 0}
        title="云端 OCR 上传确认"
        description={
          confirmQueue.length > 0
            ? `即将把第 ${fragments.findIndex((f) => f.id === confirmQueue[0]?.id) + 1} 张图片上传至 ${
                confirmQueue[0]?.safeEndpoint || selectedOcrConfig?.name || '云端服务'
              } 进行识别。图片仅用于本次识别任务。${
                confirmQueue.length > 1 ? ` (队列中仍有 ${confirmQueue.length - 1} 张待确认)` : ''
              }`
            : ''
        }
        confirmLabel="确认上传"
        cancelLabel="取消"
        onConfirm={() => {
          if (confirmQueue.length > 0) {
            const [head, ...rest] = confirmQueue;
            setConfirmQueue(rest);
            if (head) {
              const currentFrag = latestFragmentsRef.current.find((f) => f.id === head.id);
              if (currentFrag && currentFrag.status !== 'canceled') {
                void executeOcr({ ...currentFrag, ...head }, true);
              }
            }
          }
        }}
        onCancel={() => {
          if (confirmQueue.length > 0) {
            const [head, ...rest] = confirmQueue;
            setConfirmQueue(rest);
            if (head) {
              handleCancel(head.id);
            }
          }
        }}
      />
      <QrModal
        isOpen={qrValues !== null}
        onClose={() => setQrValues(null)}
        values={qrValues || []}
      />
    </div>
  );
};
