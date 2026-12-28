import { useState } from 'react';
import { Check, CircleAlert, HelpCircle, LoaderCircle } from 'lucide-react';
import { useI18n } from '../lib/i18n';

export interface Question {
  question: string;
  /** 短标题/标签；缺省时卡片回退显示「问题 N」。 */
  header?: string;
  options?: string[];
  multiSelect?: boolean;
}

export interface Answer {
  question: string;
  answer: string;
}

type QuestionState = 'open' | 'submitted' | 'settled' | 'readonly';

/**
 * 提问卡：每题单选 / 多选（有 options，含「其他」自由文本）或文本输入（无 options）；
 * 整组提交，不部分提交。提交成功后折叠为只读摘要；历史回放的 settled 态没有答案，
 * 只展示紧凑的「回答已提交」。提交失败（onAnswer 返回 false 或 reject）保持展开并内联报错。
 */
export function QuestionCard(props: {
  id: string;
  questions: Question[];
  settled?: boolean;
  /** 历史回放/实时结算带回的答案（key 为问题文本）；缺省时旧记录走「历史回答未记录」回退。 */
  answers?: Record<string, string>;
  onAnswer: (id: string, answers: Answer[]) => boolean | Promise<boolean> | void;
  /** 观察窗：可看不可答。 */
  readOnly?: boolean;
}) {
  const { t } = useI18n();
  const [single, setSingle] = useState<Record<number, string>>({});
  const [multi, setMulti] = useState<Record<number, string[]>>({});
  const [otherText, setOtherText] = useState<Record<number, string>>({});
  const [otherSelected, setOtherSelected] = useState<Record<number, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [submittedAnswers, setSubmittedAnswers] = useState<Answer[]>([]);

  const isSubmitted = submitted;
  const isHistorySettled = !isSubmitted && props.settled === true;
  const collapsed = isSubmitted || isHistorySettled;
  // 只有「历史已结算且非本次提交」才用回放答案；本次提交仍以本地提交的答案为准。
  const historyAnswers = isHistorySettled ? props.answers : undefined;
  const hasHistoryAnswers = historyAnswers !== undefined;
  const state: QuestionState = isSubmitted
    ? 'submitted'
    : props.settled === true
      ? 'settled'
      : props.readOnly === true
        ? 'readonly'
        : 'open';
  const locked = props.settled === true || props.readOnly === true;
  const disabled = locked || busy;

  const hasOptions = (q: Question) => (q.options?.length ?? 0) > 0;
  const otherOn = (i: number) => otherSelected[i] === true;
  const headerFor = (q: Question, i: number) =>
    q.header?.trim() || t('question.defaultHeader', { index: i + 1 });

  const clearSingle = (i: number) =>
    setSingle((s) => {
      if (s[i] === undefined) return s;
      const next = { ...s };
      delete next[i];
      return next;
    });

  const clearMulti = (i: number) =>
    setMulti((m) => {
      const cur = m[i];
      return cur && cur.length > 0 ? { ...m, [i]: [] } : m;
    });

  const resetOther = (i: number) => {
    setOtherSelected((o) => (o[i] ? { ...o, [i]: false } : o));
    setOtherText((prev) => (prev[i] ? { ...prev, [i]: '' } : prev));
  };

  const selectSingleOption = (i: number, opt: string) => {
    setSingle((s) => ({ ...s, [i]: opt }));
    resetOther(i);
  };

  const toggleMultiOption = (i: number, opt: string, checked: boolean) => {
    setMulti((m) => {
      const cur = m[i] ?? [];
      const next = checked ? (cur.includes(opt) ? cur : [...cur, opt]) : cur.filter((v) => v !== opt);
      return { ...m, [i]: next };
    });
    // 「其他」与普通选项互斥：选普通选项即清空其他选择与文本。
    resetOther(i);
  };

  const setOtherChoice = (i: number, selected: boolean) => {
    setOtherSelected((o) => ({ ...o, [i]: selected }));
    if (selected) {
      // 选择「其他」清空该题所有普通选项（单选、多选一致）。
      clearSingle(i);
      clearMulti(i);
    }
  };

  const changeOtherText = (i: number, value: string) => {
    setOtherText((prev) => ({ ...prev, [i]: value }));
    if (value !== '') {
      // 输入即视为选中「其他」，并清空普通选项。
      setOtherSelected((o) => (o[i] ? o : { ...o, [i]: true }));
      clearSingle(i);
      clearMulti(i);
    }
  };

  /** 与 Java TUI AskUserDialog 对齐：Other 独占；多选按选项顺序用 ", " 连接。 */
  const encodeAnswer = (q: Question, i: number): string => {
    if (!hasOptions(q)) return single[i] ?? '';
    if (otherOn(i)) {
      const text = otherText[i] ?? '';
      return text.trim() === '' ? 'Other' : text;
    }
    if (q.multiSelect === true) {
      const chosen = multi[i] ?? [];
      return (q.options ?? []).filter((opt) => chosen.includes(opt)).join(', ');
    }
    return single[i] ?? '';
  };

  const answered = props.questions.filter((q, i) => encodeAnswer(q, i).trim() !== '').length;

  const submit = async () => {
    if (disabled || collapsed) return;
    const answers: Answer[] = props.questions.map((q, i) => ({
      question: q.question,
      answer: encodeAnswer(q, i),
    }));
    setBusy(true);
    setError(null);
    try {
      const result = await props.onAnswer(props.id, answers);
      if (result === false) {
        setError(t('question.sendFailed'));
        return;
      }
      setSubmittedAnswers(answers);
      setSubmitted(true);
    } catch (e) {
      const detail = e instanceof Error && e.message.trim() ? e.message.trim() : '';
      setError(detail ? t('common.submitFailedDetail', { detail }) : t('common.submitFailed'));
    } finally {
      setBusy(false);
    }
  };

  const summaryAnswer = (i: number): { text: string; empty: boolean; history: boolean } => {
    if (!isSubmitted) {
      if (historyAnswers) {
        const raw = historyAnswers[props.questions[i]?.question ?? ''] ?? '';
        if (raw.trim() === '') return { text: t('question.unanswered'), empty: true, history: true };
        return { text: raw, empty: false, history: true };
      }
      return { text: t('question.historyMissing'), empty: true, history: false };
    }
    const raw = submittedAnswers[i]?.answer ?? '';
    if (raw.trim() === '')
      return { text: t('question.unanswered'), empty: true, history: false };
    return { text: raw, empty: false, history: false };
  };

  const summaryList = (
    <ol
      className="mew-question-list mew-question-summary"
      data-testid="question-summary"
      aria-label={t('question.submittedAnswersAria')}
    >
      {props.questions.map((q, i) => {
        const { text, empty, history } = summaryAnswer(i);
        return (
          <li
            className="mew-question-item mew-q-summary-item"
            key={i}
            data-history={history || undefined}
          >
            <div className="mew-question-q">
              <span className="mew-question-tag" data-testid="question-header">
                {headerFor(q, i)}
              </span>
              <span className="mew-question-text">{q.question}</span>
            </div>
            <div
              className="mew-q-summary-answer"
              data-empty={empty || undefined}
              data-history={history || undefined}
            >
              <span className="mew-q-summary-arrow" aria-hidden="true">
                →
              </span>
              <span className="mew-q-summary-value" data-testid="question-summary-answer">
                {text}
              </span>
            </div>
          </li>
        );
      })}
    </ol>
  );

  return (
    <section
      className="mew-question"
      data-testid="question-card"
      data-state={state}
      aria-busy={busy || undefined}
    >
      <span className="mew-question-rail" aria-hidden="true" />
      <div className="mew-question-body">
        <header className="mew-question-head">
          <span className="mew-question-glyph" aria-hidden="true">
            <HelpCircle size={15} strokeWidth={1.9} />
          </span>
          <div className="mew-question-heading">
            <span className="mew-question-eyebrow">
              {collapsed ? t('question.headerSubmitted') : t('question.headerWaiting')}
            </span>
            <span className="mew-question-sub">
              {collapsed
                ? t('question.subSubmitted')
                : t('question.subCount', { count: props.questions.length })}
            </span>
          </div>
          <div className="mew-question-state">
            {collapsed ? (
              <span className="mew-chip" data-tone="accent">
                <Check size={11} strokeWidth={2.4} aria-hidden="true" />
                {t('question.submitted')}
              </span>
            ) : props.readOnly === true ? (
              <span className="mew-chip" data-tone="muted">
                {t('common.readOnlyView')}
              </span>
            ) : (
              <span className="mew-chip" data-tone="accent">
                {t('question.pending')}
              </span>
            )}
          </div>
        </header>

        {collapsed ? (
          hasHistoryAnswers ? (
            <div className="mew-question-history" data-testid="question-history-answers">
              {summaryList}
            </div>
          ) : (
            summaryList
          )
        ) : (
          <>
            <ol className="mew-question-list">
              {props.questions.map((q, i) => {
                const options = q.options ?? [];
                const isMulti = q.multiSelect === true;
                const selectedMulti = multi[i] ?? [];
                return (
                  <li className="mew-question-item" key={i}>
                    <div className="mew-question-q">
                      <span className="mew-question-tag" data-testid="question-header">
                        {headerFor(q, i)}
                      </span>
                      <span className="mew-question-text">{q.question}</span>
                    </div>
                    {options.length > 0 ? (
                      <div
                        className="mew-q-options"
                        role={isMulti ? 'group' : 'radiogroup'}
                        aria-label={q.question}
                      >
                        {options.map((opt) => {
                          const selected = isMulti
                            ? selectedMulti.includes(opt)
                            : single[i] === opt && !otherOn(i);
                          return (
                            <label
                              className="mew-q-option"
                              key={opt}
                              data-selected={selected || undefined}
                            >
                              <input
                                type={isMulti ? 'checkbox' : 'radio'}
                                className={isMulti ? 'mew-q-check' : 'mew-q-radio'}
                                name={isMulti ? undefined : `${props.id}-q${i}`}
                                value={opt}
                                checked={selected}
                                disabled={disabled}
                                onChange={(e) => {
                                  if (isMulti) toggleMultiOption(i, opt, e.currentTarget.checked);
                                  else selectSingleOption(i, opt);
                                }}
                              />
                              <span className="mew-q-option-text">{opt}</span>
                            </label>
                          );
                        })}
                        <div className="mew-q-other" data-selected={otherOn(i) || undefined}>
                          <label
                            className="mew-q-option mew-q-other-option"
                            data-selected={otherOn(i) || undefined}
                          >
                            <input
                              type={isMulti ? 'checkbox' : 'radio'}
                              className={isMulti ? 'mew-q-check' : 'mew-q-radio'}
                              name={isMulti ? undefined : `${props.id}-q${i}`}
                              value="__other__"
                              checked={otherOn(i)}
                              disabled={disabled}
                              onChange={(e) => setOtherChoice(i, isMulti ? e.currentTarget.checked : true)}
                            />
                            <span className="mew-q-option-text">{t('question.other')}</span>
                          </label>
                          <input
                            type="text"
                            className="mew-q-other-input"
                            placeholder={t('question.otherPlaceholder')}
                            aria-label={t('question.otherAria')}
                            value={otherText[i] ?? ''}
                            disabled={disabled}
                            onChange={(e) => changeOtherText(i, e.currentTarget.value)}
                          />
                        </div>
                      </div>
                    ) : (
                      <input
                        type="text"
                        className="mew-q-input"
                        placeholder={t('question.answerPlaceholder')}
                        aria-label={q.question}
                        value={single[i] ?? ''}
                        disabled={disabled}
                        onChange={(e) => {
                          const value = e.currentTarget.value;
                          setSingle((s) => ({ ...s, [i]: value }));
                        }}
                      />
                    )}
                  </li>
                );
              })}
            </ol>

            {error && (
              <div className="mew-question-error" role="alert" data-testid="question-error">
                <CircleAlert size={13} strokeWidth={2} aria-hidden="true" />
                <span className="mew-question-error-text">{error}</span>
              </div>
            )}

            <footer className="mew-question-foot">
              <span
                className="mew-question-note"
                data-testid="question-note"
                role={busy ? 'status' : undefined}
              >
                {busy ? (
                  <>
                    <LoaderCircle className="mew-spin" size={11} strokeWidth={2} aria-hidden="true" />
                    {t('common.submitting')}
                  </>
                ) : props.readOnly === true ? (
                  t('question.readOnlyNote')
                ) : (
                  t('question.answeredCount', {
                    answered,
                    total: props.questions.length,
                  })
                )}
              </span>
              <button
                type="button"
                className="mew-btn-x is-primary"
                disabled={disabled}
                aria-busy={busy || undefined}
                onClick={() => void submit()}
              >
                {busy ? (
                  <LoaderCircle className="mew-spin" size={13} strokeWidth={2.2} aria-hidden="true" />
                ) : (
                  <Check size={13} strokeWidth={2.4} aria-hidden="true" />
                )}
                <span>{t('common.submit')}</span>
              </button>
            </footer>
          </>
        )}
      </div>
    </section>
  );
}
