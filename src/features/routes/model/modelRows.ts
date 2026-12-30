import type { Config, ModelContextConfig, ModelReasoningEffort, ModelState } from "../../../App.types";
import { indexModelSettings, modelKey, modelSetting } from "../../../modelIds";
import {
  DEFAULT_THIRD_PARTY_REASONING_EFFORTS,
  autoReasoningEfforts,
  reasoningEffortsEqual,
  resolveModelReasoningEfforts,
} from "../../../modelReasoningEfforts";
import { formatContextWindow, formatEffortRange } from "./formatters";
import type { RouteRow } from "./routeRows";

export type ModelRowView = {
  id: string;
  displayName: string;
  isDefault: boolean;
  context: ModelContextConfig | undefined;
  /** 已自定义的上下文窗口，如 1000K；跟随目录时为空串。 */
  contextLabel: string;
  /** 当前生效的思考强度档位。 */
  efforts: ModelReasoningEffort[];
  /** 上游模板或插件声明给出的自动适配档位。 */
  autoEfforts: ModelReasoningEffort[];
  /** 是否声明了不同于自动适配的档位。 */
  effortsCustom: boolean;
  effortLabel: string;
  /** 插件声明的可选档位范围；未声明时不限。 */
  supportedLevels: readonly string[] | undefined;
};

/**
 * 线路已启用模型的行内视图：上下文预算与思考强度都取自已保存的配置，
 * 不需要先向上游同步目录。第三方模型的自动适配档位在没有同步过的模板时使用默认档位。
 */
export function buildModelRows(
  config: Pick<Config, "modelContextByProvider" | "modelReasoningEffortsByProvider">,
  row: RouteRow,
  modelState: Pick<ModelState, "officialModels" | "thirdPartyModelMetadata">,
): ModelRowView[] {
  const official = row.kind === "official";
  const contexts = indexModelSettings(modelSetting(config.modelContextByProvider, row.providerId));
  const stored = indexModelSettings(
    official ? undefined : modelSetting(config.modelReasoningEffortsByProvider, row.providerId),
  );
  const capabilities = indexModelSettings(
    row.pluginId ? row.profile?.pluginRouteSpec?.modelReasoningEfforts : undefined,
  );
  const officialMetadata = new Map(modelState.officialModels.map((model) => [modelKey(model.slug), model]));
  const templates = new Map<string, readonly string[]>();
  for (const entry of modelState.thirdPartyModelMetadata ?? []) {
    const key = modelKey(entry.slug);
    if (!templates.has(key) && entry.autoSupportedReasoningEfforts?.length) {
      templates.set(key, entry.autoSupportedReasoningEfforts);
    }
  }
  const defaultKey = row.defaultModel ? modelKey(row.defaultModel) : "";

  return row.models.map((model) => {
    const key = modelKey(model.id);
    const context = contexts.get(key);
    let efforts: ModelReasoningEffort[];
    let autoEfforts: ModelReasoningEffort[];
    if (official) {
      autoEfforts = autoReasoningEfforts(officialMetadata.get(key)?.supportedReasoningEfforts);
      efforts = autoEfforts;
    } else {
      const resolved = resolveModelReasoningEfforts(
        templates.get(key) ?? DEFAULT_THIRD_PARTY_REASONING_EFFORTS,
        stored.get(key),
        capabilities.get(key),
      );
      efforts = resolved.efforts;
      autoEfforts = resolved.autoEfforts;
    }
    const effortsCustom = !official && stored.has(key) && !reasoningEffortsEqual(efforts, autoEfforts);
    return {
      id: model.id,
      displayName: model.displayName,
      isDefault: defaultKey !== "" && key === defaultKey,
      context,
      contextLabel: formatContextWindow(context),
      efforts,
      autoEfforts,
      effortsCustom,
      effortLabel: effortsCustom || official ? formatEffortRange(efforts) : "",
      supportedLevels: capabilities.get(key),
    };
  });
}
