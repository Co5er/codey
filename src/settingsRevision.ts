import { errorText } from "./appUtils";

// 后端没有独立的冲突错误码，只能按文案识别：整份保存、线路操作，以及同步或保存模型期间的修订号冲突。
const REVISION_CONFLICT_PATTERN = /Codey 设置(?:已被其他操作更新|在[^，。；]*期间已更新)/;

export function isSettingsRevisionConflict(error: unknown): boolean {
  return REVISION_CONFLICT_PATTERN.test(errorText(error));
}

/**
 * 用调用时的配置执行写操作；遇到修订号冲突时先重载并合并最新配置，再用它重试一次。
 * 其余错误原样抛出；重载失败或重试后仍冲突时，抛出说明已做处理的错误。
 */
export async function retryOnRevisionConflict<C, T>(
  current: C,
  run: (config: C) => Promise<T>,
  reload: () => Promise<C>,
): Promise<T> {
  try {
    return await run(current);
  } catch (error) {
    if (!isSettingsRevisionConflict(error)) throw error;
    let latest: C;
    try {
      latest = await reload();
    } catch (reloadError) {
      throw new Error(
        `设置已被其他操作更新，自动读取最新配置失败：${errorText(reloadError)}。请稍后重试`,
      );
    }
    try {
      return await run(latest);
    } catch (retryError) {
      if (!isSettingsRevisionConflict(retryError)) throw retryError;
      throw new Error("设置仍在被其他操作更新，已自动读取最新配置并重试一次仍未成功，请稍后重试");
    }
  }
}
