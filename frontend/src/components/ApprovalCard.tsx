import { useEffect, useId, useRef, useState } from 'react';
import { Check, CircleAlert, LoaderCircle, RotateCcw, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import type { Decision } from '../lib/approval';

/** 权限请求卡携带的权限信息（patternPreview 由后端/事件透传，老事件可能没有）。 */
export interface ApprovalPermission {
  id: string;
  toolName: string;
  description: string;
  /** 「始终允许」会记住的规则预览，例如 `src/foo*`；缺省时展示通用提示。 */
  patternPreview?: string;
}

type PendingAction = 'allow' | 'allowAlways' | 'deny';
type CardState = 'pending' | Decision;

const SETTLED_KEY: Record<Decision, string> = {
  allow: 'approval.settled.allow',
  allowAlways: 'approval.settled.allowAlways',
  deny: 'approval.settled.deny',
  settled: 'approval.settled.settled',
};

const GENERIC_RULE_HINT_KEY = 'approval.genericRuleHint';

/**
 * 权限请求卡：允许一次 / 始终允许（展示将记住的规则）/ 拒绝（可带反馈）。
 * 提交时等待 onDecide 返回的 Promise：busy 禁用全部操作、失败内联报错并可重试；
 * 成功后才本地结算（父级 decision 优先，用于 409 已处理等外部结算）。幂等由调用方与后端保证。
 */
export function ApprovalCard(props: {
  permission: ApprovalPermission;
  decision?: Decision;
  /** 历史/回放记录里的拒绝反馈（仅拒绝态展示；优先于本次提交的本地反馈）。 */
  feedback?: string;
  onDecide: (id: string, decision: Decision, feedback?: string) => Promise<void> | void;
  /** 观察窗：卡片可看不可点。 */
  readOnly?: boolean;
}) {
  const { permission, decision: decisionProp, onDecide, feedback: recordedFeedback } = props;
  const { t } = useI18n();
  const readOnly = props.readOnly === true;

  const [localDecision, setLocalDecision] = useState<Decision | undefined>(undefined);
  const [busy, setBusy] = useState<PendingAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [submittedFeedback, setSubmittedFeedback] = useState<string | undefined>(undefined);
  const lastActionRef = useRef<{ action: PendingAction; feedback?: string } | null>(null);
  const feedbackRef = useRef<HTMLTextAreaElement>(null);
  const baseId = useId();
  const ruleId = `${baseId}-rule`;
  const feedbackId = `${baseId}-feedback`;

  // 外部结算优先（例如 App 对 409 返回 settled），否则用本地成功动作。
  const effectiveDecision = decisionProp ?? localDecision;
  // 提交中始终显示待决（等 Promise 结果再结算）；失败后若父级随后结算（如 409/别处已处理），
  // 以父级为准展示已处理，否则保留错误与重试入口。
  const forcedPending = busy !== null || (error !== null && decisionProp === undefined);
  const settled = effectiveDecision !== undefined && !forcedPending;
  const state: CardState = settled && effectiveDecision ? effectiveDecision : 'pending';
  const locked = settled || readOnly;
  const disabled = locked || busy !== null;
  // 回放（或实时 settled 帧）带的拒绝反馈；空串/纯空白视为没有，旧会话无此字段。
  const historyFeedback =
    typeof recordedFeedback === 'string' && recordedFeedback.trim().length > 0
      ? recordedFeedback.trim()
      : undefined;
  // 仅拒绝态展示反馈：回放记录优先，其次本次提交的本地反馈（旧行为）。
  const shownFeedback = state === 'deny' ? historyFeedback ?? submittedFeedback : undefined;

  useEffect(() => {
    if (rejecting && !locked) feedbackRef.current?.focus();
  }, [rejecting, locked]);

  const run = async (action: PendingAction, rawFeedback?: string) => {
    if (disabled) return;
    const feedbackValue = action === 'deny' ? rawFeedback?.trim() || undefined : undefined;
    lastActionRef.current = action === 'deny' ? { action, feedback: feedbackValue } : { action };
    setBusy(action);
    setError(null);
    try {
      if (action === 'deny') {
        await onDecide(permission.id, 'deny', feedbackValue);
        setSubmittedFeedback(feedbackValue);
        setLocalDecision('deny');
      } else {
        await onDecide(permission.id, action, undefined);
        setLocalDecision(action);
      }
      setRejecting(false);
    } catch (e) {
      const detail = e instanceof Error ? e.message.trim() : typeof e === 'string' ? e.trim() : '';
      setError(detail ? t('common.submitFailedDetail', { detail }) : t('common.submitFailed'));
    } finally {
      setBusy(null);
    }
  };

  const retry = () => {
    const last = lastActionRef.current;
    if (!last || disabled) return;
    // 拒绝重试沿用用户当前可能改过的反馈；其它动作原样重放。
    if (last.action === 'deny') void run('deny', feedback);
    else void run(last.action);
  };

  const cancelReject = () => {
    if (busy !== null) return;
    setRejecting(false);
    setFeedback('');
    setError(null);
  };

  const toggleReject = () => {
    if (disabled || state !== 'pending') return;
    if (rejecting) {
      cancelReject();
      return;
    }
    setRejecting(true);
    setError(null);
  };

  const rulePattern = permission.patternPreview?.trim();
  const settledLabel = settled && effectiveDecision ? t(SETTLED_KEY[effectiveDecision]) : '';
  const stateIcon =
    state === 'allowAlways' ? (
      <ShieldCheck size={15} strokeWidth={2} />
    ) : state === 'allow' ? (
      <Check size={15} strokeWidth={2.3} />
    ) : state === 'deny' ? (
      <X size={15} strokeWidth={2.3} />
    ) : (
      <ShieldAlert size={15} strokeWidth={1.9} />
    );
  const chipIcon =
    state === 'allow' ? (
      <Check size={11} strokeWidth={2.4} aria-hidden="true" />
    ) : state === 'allowAlways' ? (
      <ShieldCheck size={11} strokeWidth={2.2} aria-hidden="true" />
    ) : state === 'deny' ? (
      <X size={11} strokeWidth={2.4} aria-hidden="true" />
    ) : null;
  const chipTone = state === 'allow' || state === 'allowAlways' ? 'accent' : state === 'deny' ? 'danger' : 'muted';

  return (
    <section
      className="mew-approval"
      data-testid="approval-card"
      data-state={state}
      aria-busy={busy !== null || undefined}
    >
      <span className="mew-approval-rail" aria-hidden="true" />
      <div className="mew-approval-body">
        <header className="mew-approval-head">
          <span className="mew-approval-glyph" aria-hidden="true">
            {stateIcon}
          </span>
          <div className="mew-approval-heading">
            <span className="mew-approval-eyebrow">{t('approval.title')}</span>
            <span
              className="mew-chip mew-approval-tool"
              data-tone={state === 'pending' ? 'warning' : state === 'allowAlways' ? 'accent' : 'muted'}
            >
              {permission.toolName}
            </span>
          </div>
          <div className="mew-approval-state">
            {settledLabel ? (
              <span className="mew-chip" data-tone={chipTone}>
                {chipIcon}
                {settledLabel}
              </span>
            ) : readOnly ? (
              <span className="mew-chip" data-tone="muted">
                {t('common.readOnlyView')}
              </span>
            ) : (
              <span className="mew-approval-wait">
                <span className="mew-pulse-dot" aria-hidden="true" />
                {t('approval.waiting')}
              </span>
            )}
          </div>
        </header>

        <p className="mew-approval-desc">{permission.description}</p>

        {shownFeedback && (
          <p
            className="mew-approval-feedback"
            data-testid="approval-feedback"
            data-history={historyFeedback !== undefined || undefined}
          >
            <span className="mew-approval-feedback-label">{t('approval.feedback')}</span>
            <span className="mew-approval-feedback-text">{shownFeedback}</span>
          </p>
        )}

        <footer className="mew-approval-foot">
          <div className="mew-approval-actions">
            <button
              type="button"
              className="mew-btn-x is-primary"
              disabled={disabled}
              aria-busy={busy === 'allow' || undefined}
              onClick={() => void run('allow')}
            >
              {busy === 'allow' ? (
                <LoaderCircle className="mew-spin" size={13} strokeWidth={2.2} aria-hidden="true" />
              ) : (
                <Check size={13} strokeWidth={2.4} aria-hidden="true" />
              )}
              <span>{t('approval.allowOnce')}</span>
            </button>
            <button
              type="button"
              className="mew-btn-x is-outline"
              disabled={disabled}
              aria-busy={busy === 'allowAlways' || undefined}
              aria-describedby={state === 'pending' ? ruleId : undefined}
              onClick={() => void run('allowAlways')}
            >
              {busy === 'allowAlways' ? (
                <LoaderCircle className="mew-spin" size={13} strokeWidth={2.2} aria-hidden="true" />
              ) : (
                <ShieldCheck size={13} strokeWidth={2.1} aria-hidden="true" />
              )}
              <span>{t('approval.allowAlways')}</span>
            </button>
            <button
              type="button"
              className="mew-btn-x is-outline-danger"
              disabled={disabled}
              aria-expanded={state === 'pending' ? rejecting : undefined}
              aria-controls={state === 'pending' && rejecting ? feedbackId : undefined}
              onClick={toggleReject}
            >
              <X size={13} strokeWidth={2.4} aria-hidden="true" />
              <span>{t('approval.deny')}</span>
            </button>
            {busy !== null && (
              <span className="mew-approval-busy" role="status" data-testid="approval-busy">
                <LoaderCircle className="mew-spin" size={12} strokeWidth={2} aria-hidden="true" />
                {t('common.submitting')}
              </span>
            )}
            {settled && readOnly && (
              <span className="mew-chip" data-tone="muted">
                {t('common.readOnlyView')}
              </span>
            )}
          </div>

          {state === 'pending' && (
            <p className="mew-approval-rule" id={ruleId} data-testid="approval-rule-preview">
              <ShieldCheck size={12} strokeWidth={2} aria-hidden="true" />
              <span>
                {t('approval.rememberAfter')}
                <code className="mew-approval-rule-code">{permission.toolName}</code>
                {rulePattern ? (
                  <>
                    {' · '}
                    <code className="mew-approval-rule-code">{rulePattern}</code>
                  </>
                ) : (
                  ` · ${t(GENERIC_RULE_HINT_KEY)}`
                )}
              </span>
            </p>
          )}

          {state === 'pending' && rejecting && (
            <div className="mew-approval-reject" data-testid="approval-reject">
              <label className="mew-approval-reject-label" htmlFor={feedbackId}>
                {t('approval.rejectLabel')}
              </label>
              <textarea
                id={feedbackId}
                ref={feedbackRef}
                className="mew-approval-feedback-input"
                rows={2}
                placeholder={t('approval.rejectPlaceholder')}
                value={feedback}
                disabled={disabled}
                onChange={(e) => setFeedback(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && busy === null) {
                    e.preventDefault();
                    e.stopPropagation();
                    cancelReject();
                  } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && disabled === false) {
                    e.preventDefault();
                    void run('deny', feedback);
                  }
                }}
              />
              <div className="mew-approval-reject-actions">
                <button
                  type="button"
                  className="mew-btn-x is-danger-solid is-sm"
                  disabled={disabled}
                  aria-busy={busy === 'deny' || undefined}
                  onClick={() => void run('deny', feedback)}
                >
                  {busy === 'deny' ? (
                    <LoaderCircle className="mew-spin" size={13} strokeWidth={2.2} aria-hidden="true" />
                  ) : (
                    <X size={13} strokeWidth={2.4} aria-hidden="true" />
                  )}
                  <span>{t('approval.confirmDeny')}</span>
                </button>
                <button
                  type="button"
                  className="mew-btn-x is-ghost is-sm"
                  disabled={busy !== null}
                  onClick={cancelReject}
                >
                  <span>{t('common.cancel')}</span>
                </button>
              </div>
            </div>
          )}

          {error && (
            <div className="mew-approval-error" role="alert" data-testid="approval-error">
              <CircleAlert size={13} strokeWidth={2} aria-hidden="true" />
              <span className="mew-approval-error-text">{error}</span>
              <button
                type="button"
                className="mew-btn-x is-outline is-sm"
                disabled={busy !== null}
                onClick={retry}
              >
                <RotateCcw size={12} strokeWidth={2.2} aria-hidden="true" />
                <span>{t('common.retry')}</span>
              </button>
            </div>
          )}
        </footer>
      </div>
    </section>
  );
}
