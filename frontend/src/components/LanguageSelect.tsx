import { useI18n, type Lang } from '../lib/i18n';

/**
 * 界面语言选择器：简体中文 / English。
 * 选项文案保持各语言自身名称（不随当前语言翻译），切换后立即生效并写入本机偏好。
 */
export function LanguageSelect({ className }: { className?: string }) {
  const { lang, setLang, t } = useI18n();
  return (
    <select
      className={className}
      data-testid="language-select"
      aria-label={t('language.label')}
      value={lang}
      onChange={(event) => setLang(event.currentTarget.value as Lang)}
    >
      <option value="zh">简体中文</option>
      <option value="en">English</option>
    </select>
  );
}
