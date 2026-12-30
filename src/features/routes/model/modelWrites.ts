import type { Config, ModelContextConfig, ModelReasoningEffort } from "../../../App.types";
import { includesModelId, modelKey, modelSetting, uniqueModelIds, withoutModelId } from "../../../modelIds";
import { normalizeReasoningEfforts } from "../../../modelReasoningEfforts";
import { enabledModelsForRoute, routeProviderId } from "../../../modelRoutes";

/**
 * 不联网即可提交的单项模型改动：启用或移除一个模型，或改一个模型的上下文预算与思考强度。
 * efforts 为 null 表示恢复跟随上游模板。
 */
export type RouteModelPatch =
  | { kind: "enable"; model: string }
  | { kind: "disable"; model: string }
  | { kind: "context"; model: string; policy: ModelContextConfig | undefined }
  | { kind: "reasoning"; model: string; efforts: readonly ModelReasoningEffort[] | null };

export type RouteModelWrite =
  | { command: "save_official_route_models"; args: Record<string, unknown> }
  | { command: "save_selected_models"; args: Record<string, unknown> };

function withoutSetting<T>(settings: Record<string, T> | undefined, available: ReadonlySet<string>, model: string) {
  const target = modelKey(model);
  // 目录变化后可能残留已不在线路上的条目，后端会拒绝它们，提交前一并剔除。
  return Object.fromEntries(
    Object.entries(settings ?? {}).filter(([name]) => modelKey(name) !== target && available.has(modelKey(name))),
  );
}

/**
 * 以已保存的线路目录为基准，把一项改动展开成后端的完整保存请求。
 * 后端按整份选择保存：未传的上下文、思考强度与速度档位保持现状，因此每次只带上改动涉及的那一类设置。
 */
export function buildRouteModelWrite(
  config: Config,
  routeId: string,
  patch: RouteModelPatch,
  officialCatalog: readonly string[],
): RouteModelWrite {
  const profile = config.profiles.find((candidate) => candidate.id === routeId);
  if (!profile) throw new Error("找不到要更新模型的线路");
  const providerId = routeProviderId(profile);
  const official = profile.authMode === "officialAccount";
  const enabled = enabledModelsForRoute(config, profile, officialCatalog);
  const saved = modelSetting(config.upstreamModelsByProvider, providerId) ?? [];
  const catalog = uniqueModelIds(official ? [...(saved.length ? saved : officialCatalog), ...enabled] : [...saved, ...enabled]);
  const model = catalog.find((candidate) => modelKey(candidate) === modelKey(patch.model)) ?? patch.model.trim();
  if (!model) throw new Error("模型 ID 不能为空");
  const inCatalog = includesModelId(catalog, model);

  let models = enabled;
  if (patch.kind === "enable") {
    if (!inCatalog) {
      throw new Error(official ? `模型 ${model} 不在该账号的可用模型列表中` : `模型 ${model} 不在该线路的模型目录中，请先在模型目录里添加`);
    }
    if (!includesModelId(enabled, model)) models = [...enabled, model];
  } else if (patch.kind === "disable") {
    models = withoutModelId(enabled, model);
    if (official && models.length === 0) throw new Error("官方账号线路至少需要保留一个模型");
  } else if (!inCatalog) {
    throw new Error(`模型 ${model} 不在该线路的模型目录中`);
  }

  const available = new Set(catalog.map(modelKey));
  const contexts = patch.kind === "context"
    ? {
        modelContexts: {
          ...withoutSetting(modelSetting(config.modelContextByProvider, providerId), available, model),
          ...(patch.policy ? { [model]: patch.policy } : {}),
        },
      }
    : {};

  if (official) {
    if (patch.kind === "reasoning") throw new Error("官方线路的思考强度由官方模型目录决定，无法单独声明");
    return {
      command: "save_official_route_models",
      args: { routeId, models, expectedRevision: config.settingsRevision, ...contexts },
    };
  }

  const efforts = patch.kind === "reasoning"
    ? {
        reasoningEfforts: {
          ...withoutSetting(modelSetting(config.modelReasoningEffortsByProvider, providerId), available, model),
          ...(patch.efforts ? { [model]: normalizeReasoningEfforts(patch.efforts) } : {}),
        },
      }
    : {};
  const manual = (modelSetting(config.manualThirdPartyModelsByProvider, providerId) ?? [])
    .filter((candidate) => includesModelId(models, candidate));
  return {
    command: "save_selected_models",
    args: {
      officialModels: [],
      thirdPartyModels: models,
      manualThirdPartyModels: manual,
      deletedThirdPartyModels: [],
      routeId,
      expectedRevision: config.settingsRevision,
      ...contexts,
      ...efforts,
    },
  };
}

/** 一项改动保存成功后的提示文案。 */
export function describeRouteModelPatch(patch: RouteModelPatch, model: string) {
  switch (patch.kind) {
    case "enable": return `已启用模型 ${model}`;
    case "disable": return `已从线路移除模型 ${model}`;
    case "context": return patch.policy ? `已保存 ${model} 的上下文预算` : `${model} 的上下文预算已恢复默认`;
    case "reasoning": return patch.efforts ? `已保存 ${model} 的思考强度` : `${model} 的思考强度已恢复自动适配`;
  }
}
