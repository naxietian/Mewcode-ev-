/**
 * 切换当前模型（桌面壳侧编排，可单测）：
 * 1. 先把新模型写进 ~/.mewcode/config.yaml（重启后端/应用后仍记得这次选择）；
 * 2. 再让运行中的后端热重载 config.yaml，使新模型立即生效。
 *
 * 写盘与重载是两步：重载失败时配置已经持久化，因此错误会保留 `model` 字段并明确提示
 * “配置已保存但后端未生效”，调用方不应把配置回滚。
 */
import { BACKEND_UNREACHABLE_ERROR, reloadBackendConfig, type ReloadBackendConfigResult } from './reload';
import { setProviderModel, setProviderReasoningEffort, isReasoningEffort } from './setup';

/** `model:set` 的返回：成功时带实际生效的模型；失败时带错误原因（配置可能已保存）。 */
export interface SetActiveModelResult {
  ok: boolean;
  model?: string;
  error?: string;
}

export interface ActiveModelDeps {
  /** 用户级 home：config.yaml 位于 `{home}/.mewcode/config.yaml`。 */
  home: string;
  /** 后端当前是否可热重载（进程存活且 url/token 已就绪）。 */
  isBackendReady: () => boolean;
  backendUrl: () => string;
  backendToken: () => string;
  /** 诊断日志；缺省不写。 */
  log?: (message: string) => void;
  /** 可注入的重载实现（测试用）；默认走 reloadBackendConfig。 */
  reload?: typeof reloadBackendConfig;
}

/** 切换当前模型：先持久化，再热重载后端；永不 reject。 */
export async function switchActiveModel(model: string, deps: ActiveModelDeps): Promise<SetActiveModelResult> {
  const target = String(model ?? '').trim();
  try {
    setProviderModel(deps.home, target);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    deps.log?.(`active model save failed: ${msg}`);
    return { ok: false, error: msg };
  }
  deps.log?.(`active model saved model=${target}`);

  if (!deps.isBackendReady()) {
    deps.log?.(`active model not reloaded: backend not running url=${deps.backendUrl() || '-'}`);
    return { ok: false, model: target, error: BACKEND_UNREACHABLE_ERROR };
  }

  const reload = deps.reload ?? reloadBackendConfig;
  let result: ReloadBackendConfigResult;
  try {
    result = await reload(deps.backendUrl(), deps.backendToken());
  } catch (e) {
    // reloadBackendConfig 约定永不 reject；这里兜底注入实现抛错的情况。
    const msg = e instanceof Error ? e.message : String(e);
    deps.log?.(`active model reload threw: ${msg}`);
    return { ok: false, model: target, error: BACKEND_UNREACHABLE_ERROR };
  }
  if (!result.ok) {
    const error = result.error ?? '模型已保存，但后端未能立即生效；请稍后重试';
    deps.log?.(`active model reload failed: ${error}`);
    return { ok: false, model: target, error };
  }
  const active = result.model ?? target;
  deps.log?.(`active model switched model=${active}`);
  return { ok: true, model: active };
}

/** `model:setReasoningEffort` 的返回：成功时带实际生效的等级（空串=默认）；失败时带原因。 */
export interface SetReasoningEffortResult {
  ok: boolean;
  reasoningEffort?: string;
  error?: string;
}

/**
 * 切换当前服务的推理等级：先持久化到 config.yaml，再热重载后端立即生效；
 * 与 switchActiveModel 一样永不 reject。传空字符串表示恢复默认（删除字段）。
 */
export async function switchReasoningEffort(
  reasoningEffort: string,
  deps: ActiveModelDeps,
): Promise<SetReasoningEffortResult> {
  const raw = String(reasoningEffort ?? '').trim().toLowerCase();
  if (raw !== '' && !isReasoningEffort(raw)) {
    return { ok: false, error: '不支持的推理等级：只允许 low / medium / high 或留空表示默认' };
  }
  try {
    setProviderReasoningEffort(deps.home, raw);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    deps.log?.(`reasoning effort save failed: ${msg}`);
    return { ok: false, error: msg };
  }
  deps.log?.(`reasoning effort saved reasoningEffort=${raw || 'default'}`);

  if (!deps.isBackendReady()) {
    deps.log?.(`reasoning effort not reloaded: backend not running url=${deps.backendUrl() || '-'}`);
    return { ok: false, reasoningEffort: raw, error: BACKEND_UNREACHABLE_ERROR };
  }

  const reload = deps.reload ?? reloadBackendConfig;
  let result: ReloadBackendConfigResult;
  try {
    result = await reload(deps.backendUrl(), deps.backendToken());
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    deps.log?.(`reasoning effort reload threw: ${msg}`);
    return { ok: false, reasoningEffort: raw, error: BACKEND_UNREACHABLE_ERROR };
  }
  if (!result.ok) {
    const error = result.error ?? '推理等级已保存，但后端未能立即生效；请稍后重试';
    deps.log?.(`reasoning effort reload failed: ${error}`);
    return { ok: false, reasoningEffort: raw, error };
  }
  deps.log?.(`reasoning effort switched reasoningEffort=${raw || 'default'}`);
  return { ok: true, reasoningEffort: raw };
}
