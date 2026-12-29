// Only installed for a verified unpackaged Windows process with the desktop companion.
(() => {
  if (window.__codeyPortableSkydive || window !== window.top) return;
  const selector = '[data-sidebar-navigation-root] button[data-skydive-launcher="true"]';
  let opening = false;
  let pending = false;
  const current = (consume) => {
    if (consume && !pending) return null;
    if (consume) pending = false;
    const runtime = window.__codeySharedRuntime;
    const clients = runtime?.statsigClients?.().filter(client =>
      client.checkGate?.("codex-app-skydive", { disableExposureLog: true }) === true);
    if (clients?.length !== 1) return null;
    const { user, sdkKey } = clients[0].getContext();
    return { userID: user?.userID, accountID: user?.customIDs?.account_id, sdkKey };
  };
  window.__codeyPortableSkydive = current;
  window.addEventListener("click", async event => {
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0) return;
    const button = event.target?.closest?.(selector);
    const runtime = window.__codeySharedRuntime;
    if (!button || button.disabled || button.getAttribute("aria-disabled") === "true" ||
        !button.getClientRects().length || !runtime?.callBridge) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (opening) return;
    opening = pending = true;
    try {
      const result = await runtime.callBridge("/skydive/open", {}, {
        timeoutMs: 18000, rejectOnUnavailable: true,
      });
      if (result?.status !== "ok") {
        runtime.showRuntimeToast(result?.message || "无法打开 Skydive，请稍后重试", "error");
      }
    } catch {
      runtime.showRuntimeToast("Skydive 启动通道不可用，请稍后重试", "error");
    } finally {
      pending = opening = false;
    }
  }, true);
})();
