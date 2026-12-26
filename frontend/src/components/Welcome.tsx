import {
  ArrowRight,
  AtSign,
  ChevronRight,
  Command,
  Keyboard,
  Sparkles,
  Terminal,
} from 'lucide-react';

const EXAMPLE_PROMPTS = [
  '帮我梳理这个仓库的结构和入口',
  '检查当前工作区的改动并总结',
  '写一个单元测试并跑通',
] as const;

export interface WelcomeProps {
  /** 是否已经配置了可用的模型服务（modelInfo.model 非空）。 */
  configured: boolean;
  onPickPrompt?: (text: string) => void;
  onOpenModelSettings: () => void;
}

/**
 * 新会话欢迎页（Reasonix 风格）：大标题 + 配置引导 + 示例 prompt + 快捷键提示。
 * 未配置模型服务时把“配置模型服务”卡片放在最前面；配置入口统一走应用内设置 → 模型服务，
 * 不再弹独立的“填 API Key”窗口。
 */
export function Welcome({ configured, onPickPrompt, onOpenModelSettings }: WelcomeProps) {
  return (
    <div className="mew-welcome" data-testid="timeline-empty">
      <div className="mew-welcome-inner">
        <div className="mew-welcome-kicker">
          <Sparkles size={13} strokeWidth={2} aria-hidden="true" />
          <span>mewcode</span>
        </div>
        <h1 className="mew-welcome-title">Hey，开始今天的创作吧！</h1>
        <p className="mew-welcome-sub">
          描述你的任务，mewcode 会读取仓库、执行命令、修改文件，把每一步摊开给你看。
        </p>

        {!configured && (
          <div className="mew-welcome-config" data-testid="welcome-config-card">
            <div className="mew-welcome-config-copy">
              <div className="mew-welcome-config-title">尚未配置模型服务</div>
              <p className="mew-welcome-config-desc">
                在「设置 → 模型服务」里选择推荐预设（DeepSeek、智谱 / Z.AI、Kimi、Qwen 等）或添加自定义供应商，
                保存后即可开始对话。
              </p>
            </div>
            <button
              type="button"
              className="mew-welcome-config-btn"
              data-testid="welcome-config-button"
              onClick={onOpenModelSettings}
            >
              配置模型服务
              <ArrowRight size={14} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        )}

        <div className="mew-empty-examples" data-testid="empty-examples">
          <div className="mew-empty-examples-title">试着这样问</div>
          <div className="mew-empty-examples-grid">
            {EXAMPLE_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                className="mew-empty-example"
                data-testid="empty-example"
                onClick={() => onPickPrompt?.(prompt)}
              >
                <span className="mew-empty-example-text">{prompt}</span>
                <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>

        <div className="mew-empty-hints">
          <div className="mew-empty-hints-row">
            <Command size={13} strokeWidth={1.9} />
            <span>
              输入 <span className="mew-kbd">/</span> 查看可用命令
            </span>
          </div>
          <div className="mew-empty-hints-row">
            <AtSign size={13} strokeWidth={1.9} />
            <span>
              <span className="mew-kbd">@</span> 引用工作区文件
            </span>
          </div>
          <div className="mew-empty-hints-row">
            <Keyboard size={13} strokeWidth={1.9} />
            <span>
              <span className="mew-kbd">Enter</span> 发送，<span className="mew-kbd">Shift+Enter</span> 换行
            </span>
          </div>
          <div className="mew-empty-hints-row">
            <Terminal size={13} strokeWidth={1.9} />
            <span>
              <span className="mew-kbd">Ctrl+`</span> 开关终端面板
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
