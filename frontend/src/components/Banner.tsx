import { AlertTriangle, Check, CircleX, Info, X } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import '../styles/banner.css';

type BannerTone = 'warning' | 'danger' | 'success' | 'info';

const TONE_ICON = {
  warning: AlertTriangle,
  danger: CircleX,
  success: Check,
  info: Info,
} as const;

/** 兼容旧的 Mantine 语义色入参；不传时按文案语义自动判定。 */
function resolveTone(text: string, color?: string): BannerTone {
  if (color === 'red') return 'danger';
  if (color === 'green' || color === 'teal') return 'success';
  if (color === 'blue' || color === 'gray') return 'info';
  if (/已导出|已复制|已保存|成功|已完成|已打开/.test(text)) return 'success';
  if (/不存在|已结束|失败|错误|无法/.test(text)) return 'danger';
  // 英文提示同样按语义判定（中文正则保留兼容）。
  if (/\b(exported|copied|saved|succeeded|completed|opened|done)\b/i.test(text)) return 'success';
  if (/\b(missing|not found|ended|failed|error|cannot|unable)\b/i.test(text)) return 'danger';
  return 'warning';
}

/**
 * 顶部 slim 提示条：重连 / 事件缺口 / 只读提示 / 导出成功等。
 * - role="status" + aria-live="polite"：内容变化时读屏友好；
 * - 传入 onClose 才渲染关闭按钮（未接线时保持原有外观与行为）。
 */
export function Banner({
  text,
  color,
  onClose,
}: {
  text: string | null;
  color?: string;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  if (!text) return null;
  const tone = resolveTone(text, color);
  const Icon = TONE_ICON[tone];
  return (
    <div className="mew-banner" data-tone={tone} role="status" aria-live="polite" aria-atomic="true">
      <div className="mew-banner-inner">
        <Icon className="mew-banner-icon" size={14} strokeWidth={2} aria-hidden="true" />
        <span className="mew-banner-text">{text}</span>
        {onClose && (
          <button
            type="button"
            className="mew-banner-close"
            aria-label={t('banner.close')}
            data-testid="banner-close"
            onClick={() => onClose()}
          >
            <X size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}
