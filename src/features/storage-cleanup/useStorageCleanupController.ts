import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "../../api";
import { errorText } from "../../appUtils";
import {
  computeSelectionSummary,
  initialSelectedIds,
  isGroupFullySelected,
  reconcileSelection,
  setGroupSelection,
  toggleParentItem,
  toggleSubItem,
} from "./state";
import type {
  CleanupScanItem,
  StorageCleanupExecutionReport,
  StorageCleanupPhase,
  StorageScanProgress,
  StorageScanReport,
  StorageScanResponse,
} from "./types";

const PROGRESS_POLL_MS = 250;
/** 页面重新进入时，超过该时长的扫描结果会自动刷新。 */
const STALE_REPORT_MS = 10 * 60 * 1000;

function generateScanId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `scan-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

/** `cancelled` 为 false 表示后端没有这次扫描可取消；旧版后端不返回该字段。 */
type CancelScanResult = { status?: string; cancelled?: boolean };

function requestScanCancel(scanId: string) {
  return invoke<CancelScanResult>("cancel_storage_cleanup_scan", { scanId });
}

// 页面卸载或被新的扫描取代时，旧扫描的结果已无人使用；通知后端停止即可，不依赖其结果。
function abandonRemoteScan(scanId: string) {
  void requestScanCancel(scanId).catch(() => {});
}

export type RunningScanProgress = Extract<StorageScanProgress, { status: "running" }>;

export function useStorageCleanupController(active: boolean) {
  const [phase, setPhase] = useState<StorageCleanupPhase>("idle");
  const [report, setReport] = useState<StorageScanReport | null>(null);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [executionReport, setExecutionReport] =
    useState<StorageCleanupExecutionReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState<RunningScanProgress | null>(null);
  const [activeScanId, setActiveScanId] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);

  const scanIdRef = useRef<string | null>(null);
  // 已向后端提出取消、尚未得到确认的扫描。
  const cancelRequestRef = useRef<string | null>(null);
  const progressInFlightRef = useRef(false);
  const reportRef = useRef<StorageScanReport | null>(null);
  const selectedRef = useRef<ReadonlySet<string>>(selectedIds);
  const autoScannedRef = useRef(false);
  reportRef.current = report;
  selectedRef.current = selectedIds;

  // 卸载时取消仍在进行的扫描；同时重置自动扫描标记，开发模式下的重复挂载会重新发起扫描。
  useEffect(
    () => () => {
      const running = scanIdRef.current;
      scanIdRef.current = null;
      autoScannedRef.current = false;
      if (running) abandonRemoteScan(running);
    },
    [],
  );

  // 当前扫描结束（完成、被取消或出错）：等待中的取消请求随之失效。
  const endScan = useCallback(() => {
    scanIdRef.current = null;
    cancelRequestRef.current = null;
    setActiveScanId(null);
    setCancelling(false);
  }, []);

  const startScan = useCallback(async (options?: { keepExecution?: boolean }) => {
    const scanId = generateScanId();
    const previous = scanIdRef.current;
    scanIdRef.current = scanId;
    cancelRequestRef.current = null;
    if (previous) abandonRemoteScan(previous);

    setActiveScanId(scanId);
    setCancelling(false);
    setProgress(null);
    setPhase("scanning");
    setError(null);
    setNotice(null);
    if (!options?.keepExecution) setExecutionReport(null);

    try {
      const response = await invoke<StorageScanResponse>("scan_storage_cleanup", { scanId });
      if (scanIdRef.current !== scanId) return;
      endScan();
      if (response.status === "cancelled") {
        setPhase(reportRef.current ? "ready" : "idle");
        setNotice("已取消扫描，没有改动任何文件。");
        return;
      }
      setSelectedIds(reconcileSelection(reportRef.current, selectedRef.current, response));
      setReport(response);
      setPhase("ready");
    } catch (cause) {
      if (scanIdRef.current !== scanId) return;
      endScan();
      setError(errorText(cause));
      setPhase(reportRef.current ? "ready" : "idle");
    }
  }, [endScan]);

  useEffect(() => {
    if (!active) return;
    if (!autoScannedRef.current) {
      autoScannedRef.current = true;
      void startScan();
      return;
    }
    const current = reportRef.current;
    if (phase === "ready" && current && Date.now() - current.scannedAtMs > STALE_REPORT_MS) {
      void startScan({ keepExecution: true });
    }
    // 仅在页面激活状态变化时检查，避免阶段切换触发重复扫描。
  }, [active, startScan]);

  useEffect(() => {
    if (phase !== "scanning" || !activeScanId) return;
    let stopped = false;
    let timer: number | undefined;
    // 上一次查询返回后才安排下一次；后端响应慢时不会按固定间隔堆叠请求。
    const poll = async () => {
      if (!progressInFlightRef.current) {
        progressInFlightRef.current = true;
        try {
          const next = await invoke<StorageScanProgress>("get_storage_cleanup_scan_progress", {
            scanId: activeScanId,
          });
          if (!stopped && next.status === "running") setProgress(next);
        } catch {
          // 进度只用于展示，查询失败时保持上一次的状态
        } finally {
          progressInFlightRef.current = false;
        }
      }
      if (!stopped) timer = window.setTimeout(() => void poll(), PROGRESS_POLL_MS);
    };
    void poll();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [activeScanId, phase]);

  // 取消只是向后端提出请求：得到确认后才把界面切到已取消，期间扫描仍可能先自行结束。
  const cancelScan = useCallback(() => {
    const scanId = scanIdRef.current;
    if (!scanId || cancelRequestRef.current === scanId) return;
    cancelRequestRef.current = scanId;
    setCancelling(true);
    void requestScanCancel(scanId).then(
      (result) => {
        if (cancelRequestRef.current !== scanId) return;
        if (result?.cancelled === false) {
          // 后端已没有这次扫描：它刚好结束，结果由扫描请求自己交付。
          cancelRequestRef.current = null;
          setCancelling(false);
          return;
        }
        endScan();
        setProgress(null);
        setPhase(reportRef.current ? "ready" : "idle");
        setNotice("已取消扫描，没有改动任何文件。");
      },
      (cause) => {
        if (cancelRequestRef.current !== scanId) return;
        cancelRequestRef.current = null;
        setCancelling(false);
        setError(`取消扫描失败：${errorText(cause)}`);
      },
    );
  }, [endScan]);

  const selection = useMemo(
    () => computeSelectionSummary(report, selectedIds),
    [report, selectedIds],
  );

  const toggleItem = useCallback((item: CleanupScanItem) => {
    setSelectedIds((prev) => toggleParentItem(item, prev));
  }, []);

  const toggleSubItemSelection = useCallback((item: CleanupScanItem, childId: string) => {
    setSelectedIds((prev) => toggleSubItem(item, childId, prev));
  }, []);

  const toggleGroup = useCallback((items: CleanupScanItem[]) => {
    setSelectedIds((prev) => setGroupSelection(items, prev, !isGroupFullySelected(items, prev)));
  }, []);

  const resetSelection = useCallback(() => {
    if (reportRef.current) setSelectedIds(initialSelectedIds(reportRef.current));
  }, []);

  const clearSelection = useCallback(() => setSelectedIds(new Set()), []);

  const openConfirm = useCallback(() => {
    if (phase !== "ready" || !selection.canPreview) return;
    setError(null);
    setPhase("confirming");
  }, [phase, selection.canPreview]);

  const closeConfirm = useCallback(() => {
    setPhase((current) => (current === "confirming" ? "ready" : current));
  }, []);

  const confirmDelete = useCallback(async () => {
    if (!report || phase !== "confirming" || !selection.canPreview) return;
    setPhase("executing");
    setError(null);
    try {
      const result = await invoke<StorageCleanupExecutionReport>("execute_storage_cleanup", {
        scanId: report.scanId,
        selectedItemIds: selection.payloadIds,
        confirmed: true,
        confirmedProtected: selection.includesProtected,
      });
      setExecutionReport(result);
      // 执行会消耗本次扫描快照，立即重新扫描以展示剩余内容。
      void startScan({ keepExecution: true });
    } catch (cause) {
      setError(errorText(cause));
      setPhase("ready");
    }
  }, [phase, report, selection.canPreview, selection.includesProtected, selection.payloadIds, startScan]);

  const revealPath = useCallback(async (path: string) => {
    const current = reportRef.current;
    if (!current) return;
    try {
      await invoke("reveal_storage_cleanup_path", { scanId: current.scanId, path });
    } catch (cause) {
      setError(errorText(cause));
    }
  }, []);

  const dismissExecution = useCallback(() => setExecutionReport(null), []);
  const dismissNotice = useCallback(() => setNotice(null), []);

  return {
    phase,
    cancelling,
    report,
    progress,
    selectedIds,
    selection,
    executionReport,
    error,
    notice,
    startScan,
    cancelScan,
    toggleItem,
    toggleSubItem: toggleSubItemSelection,
    toggleGroup,
    resetSelection,
    clearSelection,
    openConfirm,
    closeConfirm,
    confirmDelete,
    revealPath,
    dismissExecution,
    dismissNotice,
  };
}

export type StorageCleanupController = ReturnType<typeof useStorageCleanupController>;
