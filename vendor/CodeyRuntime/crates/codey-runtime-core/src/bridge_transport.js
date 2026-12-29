// Evaluated by the CDP installer with the target's binding name and session.
((bindingName, bridgeSession) => {
  if (window.top && window.top !== window) return;

  const installDocument = (docId) => {
    const previousCallbacks = window.__codexSessionDeleteCallbacks;
    window.__codexSessionDeleteBridge?.retire?.();
    if (previousCallbacks && typeof previousCallbacks.forEach === "function") {
      previousCallbacks.forEach((callback) => {
        if (callback?.timeout) window.clearTimeout(callback.timeout);
        callback?.resolve?.(reinstalled());
      });
      previousCallbacks.clear();
    }

    const callbacks = new Map();
    window.__codexSessionDeleteCallbacks = callbacks;
    let sequence = 0;
    const send = (message) => window[bindingName](JSON.stringify({
      ...message, sessionId: bridgeSession, docId,
    }));
    const takeCallback = (id) => {
      const callback = callbacks.get(id);
      if (!callback) return null;
      callbacks.delete(id);
      if (callback.timeout) window.clearTimeout(callback.timeout);
      return callback;
    };
    window.__codexSessionDeleteResolve = (responseDocId, id, result) => {
      if (responseDocId !== docId) return;
      takeCallback(id)?.resolve(result);
    };
    window.__codexSessionDeleteReject = (responseDocId, id, message) => {
      if (responseDocId !== docId) return;
      takeCallback(id)?.resolve({ status: "failed", code: "bridge_request_failed", message });
    };
    const bridge = (path, payload, options = {}) => new Promise((resolve) => {
      if (window.__codexSessionDeleteCallbacks !== callbacks) {
        resolve(reinstalled());
        return;
      }
      const id = String(++sequence);
      const configuredTimeout = Number(options?.timeoutMs);
      const timeoutMs = Number.isFinite(configuredTimeout)
        ? Math.max(250, Math.min(configuredTimeout, 60_000))
        : 0;
      const callback = { resolve, timeout: 0 };
      callbacks.set(id, callback);
      if (timeoutMs > 0) {
        callback.timeout = window.setTimeout(() => {
          takeCallback(id)?.resolve({
            status: "failed", code: "bridge_timeout", message: "Codey 后端响应超时", timeout: true,
          });
        }, timeoutMs);
      }
      try {
        send({ id, path, payload });
      } catch (error) {
        takeCallback(id)?.resolve({
          status: "failed", code: "bridge_unavailable",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });
    bridge.installDocument = installDocument;
    bridge.retire = () => {
      // A detached CDP session may already have removed the old binding.
      try { send({ type: "retire" }); } catch { /* Local callbacks are still settled above. */ }
    };
    window.__codexSessionDeleteBridge = bridge;
    send({ type: "document" });
  };
  const reinstalled = () => ({
    status: "failed", code: "bridge_reinstalled", message: "Codey 桥接已重新注入，请重试",
  });
  // The core transport also works without Codey's optional page helpers.
  const nonce = window.crypto.getRandomValues(new Uint8Array(16));
  installDocument(Array.from(nonce, (byte) => byte.toString(16).padStart(2, "0")).join(""));
})
