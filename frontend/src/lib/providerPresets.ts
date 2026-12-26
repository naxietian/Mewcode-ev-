/**
 * 推荐预设：Reasonix 风格的常用模型厂商目录。
 *
 * 全部走 OpenAI 兼容协议（Chat Completions）。每个预设对应一个可一键添加的
 * 模型服务：Base URL、密钥环境变量、默认模型与候选模型列表。添加时写入编辑态，
 * 由用户在「自定义供应商」里确认后点击「保存更改」落盘。
 */
export type PresetProtocol = 'openai-compat';

export interface ProviderPreset {
  /** 稳定的预设 id（同时用作测试与图标映射键）。 */
  id: string;
  /** 厂商图标标识（对应 assets/vendor-marks 里的 mark 文件；缺省时用字母块）。 */
  vendor: string;
  /** 列表与表单里展示的厂商名。 */
  label: string;
  /** 一句话简介。 */
  description: string;
  /** 写入 config.yaml 的 provider.name 默认值（小写短名，便于识别）。 */
  name: string;
  protocol: PresetProtocol;
  baseUrl: string;
  /** 密钥默认保存到的环境变量名；API Key 留空时后端读取它。 */
  keyEnv: string;
  /** 默认模型（选中第一个/当前模型）。 */
  defaultModel: string;
  /** 该厂商下常见的候选模型（顺序即模型列表展示顺序）。 */
  models: string[];
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'deepseek',
    vendor: 'deepseek',
    label: 'DeepSeek',
    description: 'DeepSeek 官方开放平台，原生支持 Chat Completions。',
    name: 'deepseek',
    protocol: 'openai-compat',
    baseUrl: 'https://api.deepseek.com/v1',
    keyEnv: 'DEEPSEEK_API_KEY',
    defaultModel: 'deepseek-flash',
    models: ['deepseek-flash', 'deepseek-v4-pro'],
  },
  {
    id: 'opencode',
    vendor: 'opencode',
    label: 'OpenCode Go',
    description: 'OpenCode Go 聚合网关，一个 Key 调用多家主流模型。',
    name: 'opencode',
    protocol: 'openai-compat',
    baseUrl: 'https://opencode.ai/zen/go/v1',
    keyEnv: 'OPENCODE_GO_API_KEY',
    defaultModel: 'glm-5.2',
    models: [
      'glm-5.2',
      'glm-5.1',
      'kimi-k3',
      'kimi-k2.7-code',
      'kimi-k2.6',
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'mimo-v2.5-pro',
      'mimo-v2.5',
    ],
  },
  {
    id: 'zhipu',
    vendor: 'zhipu',
    label: '智谱 / Z.AI',
    description: '智谱开放平台，GLM 系列模型，覆盖旗舰与轻量版本。',
    name: 'zhipu',
    protocol: 'openai-compat',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    keyEnv: 'GLM_API_KEY',
    defaultModel: 'glm-5.2',
    models: [
      'glm-5.3',
      'glm-5.3-flash',
      'glm-5.2',
      'glm-5.1',
      'glm-5',
      'glm-5-turbo',
      'glm-5v-turbo',
      'glm-4.7',
      'glm-4.7-flash',
      'glm-4.7-flashx',
      'glm-4.6',
      'glm-4.5',
      'glm-4.5-air',
      'glm-4.5-flash',
    ],
  },
  {
    id: 'longcat',
    vendor: 'longcat',
    label: 'LongCat',
    description: 'LongCat 官方接口，面向长上下文对话场景。',
    name: 'longcat',
    protocol: 'openai-compat',
    baseUrl: 'https://api.longcat.chat/openai/v1',
    keyEnv: 'LONGCAT_API_KEY',
    defaultModel: 'LongCat-2.0',
    models: ['LongCat-2.0'],
  },
  {
    id: 'tokenrhythm',
    vendor: 'tokenrhythm',
    label: '基元律动',
    description: '基元律动聚合服务，覆盖 DeepSeek、GLM、Kimi、Qwen 等模型。',
    name: 'tokenrhythm',
    protocol: 'openai-compat',
    baseUrl: 'https://tokenrhythm.studio/v1',
    keyEnv: 'TOKEN_RHYTHM_API_KEY',
    defaultModel: 'deepseek-v4-flash',
    models: [
      'deepseek-v4-flash',
      'deepseek-v4-pro',
      'glm-5',
      'glm-5.1',
      'kimi-k2.5',
      'kimi-k2.6',
      'mimo-v2.5-pro',
      'qwen3.7-max',
      'kimi-k2.7-code',
      'glm-5.2',
      'qwen3.8-max',
      'deepseek-v4-flash-0731',
    ],
  },
  {
    id: 'kimi',
    vendor: 'kimi',
    label: 'Moonshot / Kimi',
    description: 'Moonshot 开放平台，Kimi 系列模型与代码增强版本。',
    name: 'kimi',
    protocol: 'openai-compat',
    baseUrl: 'https://api.moonshot.cn/v1',
    keyEnv: 'KIMI_API_KEY',
    defaultModel: 'kimi-k2.7-code',
    models: [
      'kimi-k3',
      'kimi-k2.7-code',
      'kimi-k2.7-code-highspeed',
      'kimi-k2.6',
      'kimi-k2.5',
    ],
  },
  {
    id: 'minimax',
    vendor: 'minimax',
    label: 'MiniMax',
    description: 'MiniMax 官方开放平台，MiniMax M 系列模型。',
    name: 'minimax',
    protocol: 'openai-compat',
    baseUrl: 'https://api.minimaxi.com/v1',
    keyEnv: 'MINIMAX_API_KEY',
    defaultModel: 'MiniMax-M3.1-Flash',
    models: ['MiniMax-M3.1-Flash', 'MiniMax-M3'],
  },
  {
    id: 'mimo',
    vendor: 'mimo',
    label: 'MiMo',
    description: '小米 MiMo 开放平台，MiMo 系列模型。',
    name: 'mimo',
    protocol: 'openai-compat',
    baseUrl: 'https://api.xiaomimimo.com/v1',
    keyEnv: 'MIMO_API_KEY',
    defaultModel: 'mimo-v2.6-pro',
    models: ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed', 'mimo-v2.5-pro', 'mimo-v2.5'],
  },
  {
    id: 'qwen',
    vendor: 'qwen',
    label: '阿里云百炼 / Qwen',
    description: '阿里云百炼兼容模式，Qwen 系列及托管的第三方模型。',
    name: 'qwen',
    protocol: 'openai-compat',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    keyEnv: 'QWEN_API_KEY',
    defaultModel: 'qwen3.7-plus',
    models: [
      'qwen3.7-plus',
      'qwen3.7-max',
      'qwen3.6-plus',
      'qwen3.5-plus',
      'qwen3-max-2026-01-23',
      'qwen3-coder-next',
      'qwen3-coder-plus',
      'glm-5',
      'glm-4.7',
      'kimi-k2.5',
    ],
  },
];

export function findPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}

/** 归一化 Base URL 用于比较（忽略大小写、尾部斜杠与首尾空白）。 */
export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '').toLowerCase();
}
