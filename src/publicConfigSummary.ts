import type { Config } from "./App.types";

/**
 * `codey:config-changed` 在页面全局派发，同一文档内的任何脚本都能监听。
 * 载荷只带注入脚本实际读取的非敏感字段；线路、通知通道等配置不得进入事件。
 */
export function publicConfigSummary(config: Config) {
  return {
    settingsRevision: config.settingsRevision,
    codeyUpdatePolicy: config.codeyUpdatePolicy,
    hideFullAccessWarning: config.hideFullAccessWarning,
    promptOptimization: {
      enabled: config.promptOptimization.enabled,
      mode: config.promptOptimization.mode,
      apiKeyConfigured: config.promptOptimization.apiKeyConfigured,
    },
  };
}
