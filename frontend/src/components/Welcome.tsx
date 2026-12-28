import {
  ArrowRight,
  AtSign,
  ChevronRight,
  Command,
  Keyboard,
  Sparkles,
  Terminal,
} from 'lucide-react';
import { useI18n } from '../lib/i18n';

const EXAMPLE_PROMPT_KEYS = ['welcome.example0', 'welcome.example1', 'welcome.example2'] as const;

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
  const { t } = useI18n();
  const prompts = EXAMPLE_PROMPT_KEYS.map((key) => t(key));
  return (
    <div className="mew-welcome" data-testid="timeline-empty">
      <div className="mew-welcome-inner">
        <div className="mew-welcome-kicker">
          <Sparkles size={13} strokeWidth={2} aria-hidden="true" />
          <span>mewcode</span>
        </div>
        <h1 className="mew-welcome-title">{t('welcome.title')}</h1>
        <p className="mew-welcome-sub">{t('welcome.subtitle')}</p>

        {!configured && (
          <div className="mew-welcome-config" data-testid="welcome-config-card">
            <div className="mew-welcome-config-copy">
              <div className="mew-welcome-config-title">{t('welcome.configTitle')}</div>
              <p className="mew-welcome-config-desc">{t('welcome.configDesc')}</p>
            </div>
            <button
              type="button"
              className="mew-welcome-config-btn"
              data-testid="welcome-config-button"
              onClick={onOpenModelSettings}
            >
              {t('welcome.configButton')}
              <ArrowRight size={14} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        )}

        <div className="mew-empty-examples" data-testid="empty-examples">
          <div className="mew-empty-examples-title">{t('welcome.examplesTitle')}</div>
          <div className="mew-empty-examples-grid">
            {prompts.map((prompt) => (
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
              {t('welcome.hintCommandsBefore')}
              <span className="mew-kbd">/</span>
              {t('welcome.hintCommandsAfter')}
            </span>
          </div>
          <div className="mew-empty-hints-row">
            <AtSign size={13} strokeWidth={1.9} />
            <span>
              {t('welcome.hintMentionBefore')}
              <span className="mew-kbd">@</span>
              {t('welcome.hintMentionAfter')}
            </span>
          </div>
          <div className="mew-empty-hints-row">
            <Keyboard size={13} strokeWidth={1.9} />
            <span>
              {t('welcome.hintSendBefore')}
              <span className="mew-kbd">Enter</span>
              {t('welcome.hintSendBetween')}
              <span className="mew-kbd">Shift+Enter</span>
              {t('welcome.hintSendAfter')}
            </span>
          </div>
          <div className="mew-empty-hints-row">
            <Terminal size={13} strokeWidth={1.9} />
            <span>
              {t('welcome.hintTerminalBefore')}
              <span className="mew-kbd">Ctrl+`</span>
              {t('welcome.hintTerminalAfter')}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
