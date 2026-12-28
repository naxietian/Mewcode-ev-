import { useCallback, useEffect } from 'react';
import { getPrefs, setPref, usePrefs } from './prefs';

/** 界面语言：简体中文 / English。与 prefs.language 保持一致。 */
export type Lang = 'zh' | 'en';

type Vars = Record<string, string | number>;
export type Translate = (key: string, vars?: Vars) => string;

/**
 * 词典：zh 为基准语言，en 缺失的 key 会回退到 zh，再回退到 key 本身。
 * 约定：默认中文文案必须与改造前完全一致，避免破坏既有断言。
 */
const dict: Record<Lang, Record<string, string>> = {
  zh: {
    'language.label': '界面语言',
    'common.cancel': '取消',
    'common.retry': '重试',
    'common.submit': '提交',
    'common.submitting': '提交中…',
    'common.submitFailed': '提交失败，请重试',
    'common.submitFailedDetail': '提交失败：{detail}',
    'common.readOnlyView': '观察窗只读',

    // Welcome
    'welcome.title': 'Hey，开始今天的创作吧！',
    'welcome.subtitle': '描述你的任务，mewcode 会读取仓库、执行命令、修改文件，把每一步摊开给你看。',
    'welcome.configTitle': '尚未配置模型服务',
    'welcome.configDesc':
      '在「设置 → 模型服务」里选择推荐预设（DeepSeek、智谱 / Z.AI、Kimi、Qwen 等）或添加自定义供应商，保存后即可开始对话。',
    'welcome.configButton': '配置模型服务',
    'welcome.examplesTitle': '试着这样问',
    'welcome.example0': '帮我梳理这个仓库的结构和入口',
    'welcome.example1': '检查当前工作区的改动并总结',
    'welcome.example2': '写一个单元测试并跑通',
    'welcome.hintCommandsBefore': '输入 ',
    'welcome.hintCommandsAfter': ' 查看可用命令',
    'welcome.hintMentionBefore': '',
    'welcome.hintMentionAfter': ' 引用工作区文件',
    'welcome.hintSendBefore': '',
    'welcome.hintSendBetween': ' 发送，',
    'welcome.hintSendAfter': ' 换行',
    'welcome.hintTerminalBefore': '',
    'welcome.hintTerminalAfter': ' 开关终端面板',

    // Banner
    'banner.close': '关闭提示',

    // StatusBar
    'status.noSession': '无会话',
    'status.blocks': '· {count} 块',
    'status.turn': '本轮 ↑{input} ↓{output}',
    'status.turnEmpty': '本轮 —',
    'status.total': '累计 ↑{input} ↓{output}',
    'status.contextTitle': '上下文 {used} / {window} tokens',
    'status.context': '上下文',
    'status.contextAria': '上下文占用',
    'status.collapseAria': '收起状态栏详情',
    'status.expandAria': '展开状态栏详情',
    'status.collapseTitle': '收起状态栏',
    'status.collapse': '收起',
    'status.details': '详情',

    // ApprovalCard
    'approval.title': '权限请求',
    'approval.settled.allow': '已允许',
    'approval.settled.allowAlways': '已允许（始终）',
    'approval.settled.deny': '已拒绝',
    'approval.settled.settled': '已处理',
    'approval.genericRuleHint': '后续同类调用自动允许',
    'approval.waiting': '等待你的确认',
    'approval.feedback': '反馈：',
    'approval.allowOnce': '允许一次',
    'approval.allowAlways': '始终允许',
    'approval.deny': '拒绝',
    'approval.rememberAfter': '始终允许后记住：',
    'approval.rejectLabel': '告诉模型怎么改（可选）',
    'approval.rejectPlaceholder': '例如：不要改这个文件，改用只读检查',
    'approval.confirmDeny': '确认拒绝',

    // QuestionCard
    'question.defaultHeader': '问题 {index}',
    'question.headerSubmitted': '回答已提交',
    'question.headerWaiting': '需要你的回答',
    'question.subSubmitted': '以下回答已随对话提交',
    'question.subCount': '共 {count} 题 · 整组提交，不部分提交',
    'question.submitted': '已提交',
    'question.pending': '待回答',
    'question.other': '其他',
    'question.otherPlaceholder': '输入其他回答…',
    'question.otherAria': '其他回答',
    'question.answerPlaceholder': '输入回答…',
    'question.unanswered': '未作答',
    'question.historyMissing': '历史回答未记录',
    'question.submittedAnswersAria': '已提交的回答',
    'question.readOnlyNote': '只读',
    'question.answeredCount': '已作答 {answered}/{total}',
    'question.sendFailed': '答案未能发送，请检查连接后重试',

    // Composer
    'composer.placeholder': '给 mewcode 说点什么…（/ 调出指令）',
    'composer.placeholderDisabled': '未连接，恢复后可发送…',
    'composer.inputAria': '输入消息',
    'composer.attachAria': '添加附件',
    'composer.attachTitle':
      '添加附件（支持任意文件、粘贴、拖拽；图片最多 {imageMax} 张、单张 ≤ 5 MB；单个文件 ≤ 20 MB、最多 {fileMax} 个）',
    'composer.selectAttachment': '选择附件',
    'composer.planMode': '计划模式',
    'composer.planTitle': '计划模式；选择审批模式将退出计划模式',
    'composer.permToggleTitle': '切换审批模式',
    'composer.permMenuAria': '审批模式',
    'composer.permDefaultLabel': '仅可查看',
    'composer.permDefaultDesc': '读取文件；修改或外部操作需要你授权',
    'composer.permAcceptLabel': '工作区内修改',
    'composer.permAcceptDesc':
      '文件工具限定在当前工作区，越界写入需要你授权；Shell 命令以当前系统账户运行，不受沙箱限制',
    'composer.permBypassLabel': '完全权限',
    'composer.permBypassDesc': '以当前系统账户运行；不使用文件和网络沙箱',
    'composer.recommended': '推荐',
    'composer.commandMenuAria': '命令候选',
    'composer.commandFoot': '↑↓ 选择 · Enter / Tab 采用 · Esc 关闭',
    'composer.commandEmpty': '输入 / 调用指令 · 暂无可用指令',
    'composer.commandNoMatch': '没有匹配「{query}」的指令',
    'composer.commandEmptyFoot': 'Enter 发送原文 · Esc 关闭',
    'composer.resizeAria': '拖动调整输入框高度',
    'composer.mentionAria': '文件补全',
    'composer.mentionLoading': '搜索中…',
    'composer.mentionError': '文件搜索失败，可按 Esc 关闭',
    'composer.mentionEmpty': '没有匹配的文件',
    'composer.imagesTitle': '图片',
    'composer.viewLarge': '查看大图',
    'composer.viewLargeNamed': '查看大图：{name}',
    'composer.viewLargeTitle': '点击查看大图',
    'composer.imagePreview': '图片预览',
    'composer.imagePreviewNamed': '图片预览：{name}',
    'composer.imagePreviewIndexed': '图片预览 {index}',
    'composer.removeImage': '移除图片',
    'composer.filesTitle': '文件',
    'composer.removeFile': '移除文件',
    'composer.closeImageError': '关闭图片提示',
    'composer.dropHint': '松开以添加附件',
    'composer.subagentsOffTitle': '子智能体与团队工具已关闭；可在模型菜单中开启',
    'composer.subagentsOffChip': '子智能体已关闭',
    'composer.currentModelTitle': '当前模型：{model}',
    'composer.selectModel': '选择模型',
    'composer.reasoningBadge': '推理 {level}',
    'composer.reasoningBadgeTitle': '推理等级：{level}',
    'composer.stop': '停止',
    'composer.stopping': '停止中…',
    'composer.send': '发送',
    'composer.modelSearchPlaceholder': '搜索模型或供应商…',
    'composer.modelSearchAria': '搜索模型或供应商',
    'composer.clearSearch': '清除搜索',
    'composer.modelListAria': '模型列表',
    'composer.modelNoMatch': '没有匹配的模型',
    'composer.modelEmpty': '还没有可用模型；在设置里配置模型服务',
    'composer.contextWindowTitle': '上下文窗口 {tokens} tokens',
    'composer.favoriteRemove': '取消收藏 {model}',
    'composer.favoriteAdd': '收藏 {model}',
    'composer.favoriteRemoveTitle': '取消收藏',
    'composer.favoriteAddTitle': '收藏模型',
    'composer.reasoningRowTitle': '仅对支持推理等级的模型/接口生效；默认不发送 reasoning_effort',
    'composer.reasoningLabel': '推理等级',
    'composer.reasoningDefault': '默认',
    'composer.reasoningLow': 'Low',
    'composer.reasoningMedium': 'Medium',
    'composer.reasoningHigh': 'High',
    'composer.reasoningDefaultTitle': '跟随模型/供应商默认（不发送 reasoning_effort）',
    'composer.reasoningSendTitle': '发送 reasoning_effort: {value}',
    'composer.subagentsStreamingTitle': '切换将在下一轮工具调用生效',
    'composer.subagentsTitle': '子智能体',
    'composer.subagentsDesc': '允许主智能体派发子任务与团队协作',
    'composer.subagentsOn': '开启',
    'composer.subagentsOff': '关闭',
    'composer.configureModel': '配置模型 ›',
    'composer.providerFallback': '当前服务',
    'composer.lightboxAria': '图片预览',
    'composer.lightboxClose': '关闭图片预览',
    'composer.lightboxPrev': '上一张',
    'composer.lightboxNext': '下一张',
    'composer.lightboxPrevAria': '上一张',
    'composer.lightboxNextAria': '下一张',
    'composer.errorTooManyImages': '每条消息最多添加 {max} 张图片',
    'composer.errorImageTooLarge': '图片过大{name}（{size}，单张不能超过 5 MB）',
    'composer.errorImageRead': '读取图片失败{name}',
    'composer.errorTooManyFiles': '每条消息最多添加 {max} 个文件',
    'composer.errorFileTooLarge': '文件过大：{name}（{size}，单文件不能超过 20 MB）',
    'composer.errorFileRead': '读取文件失败：{name}',
    'composer.errorNameSuffix': '：{name}',
    'composer.errorSeparator': '；',
    'composer.unnamedFile': '未命名文件',
  },
  en: {
    'language.label': 'Language',
    'common.cancel': 'Cancel',
    'common.retry': 'Retry',
    'common.submit': 'Submit',
    'common.submitting': 'Submitting…',
    'common.submitFailed': 'Failed to submit. Please try again.',
    'common.submitFailedDetail': 'Failed to submit: {detail}',
    'common.readOnlyView': 'Read-only view',

    // Welcome
    'welcome.title': "Hey, let's start creating today!",
    'welcome.subtitle':
      'Describe your task and mewcode will read the repo, run commands, and edit files—showing you every step along the way.',
    'welcome.configTitle': 'No model service configured yet',
    'welcome.configDesc':
      'Go to Settings → Model Services to choose a recommended preset (DeepSeek, Zhipu / Z.AI, Kimi, Qwen, etc.) or add a custom provider, then save to start chatting.',
    'welcome.configButton': 'Configure model service',
    'welcome.examplesTitle': 'Try asking',
    'welcome.example0': 'Walk me through this repository’s structure and entry points',
    'welcome.example1': 'Review the current workspace changes and summarize them',
    'welcome.example2': 'Write a unit test and make it pass',
    'welcome.hintCommandsBefore': 'Type ',
    'welcome.hintCommandsAfter': ' to see available commands',
    'welcome.hintMentionBefore': 'Use ',
    'welcome.hintMentionAfter': ' to reference workspace files',
    'welcome.hintSendBefore': 'Press ',
    'welcome.hintSendBetween': ' to send, ',
    'welcome.hintSendAfter': ' for a new line',
    'welcome.hintTerminalBefore': 'Press ',
    'welcome.hintTerminalAfter': ' to toggle the terminal panel',

    // Banner
    'banner.close': 'Dismiss notification',

    // StatusBar
    'status.noSession': 'No session',
    'status.blocks': '· {count} blocks',
    'status.turn': 'Turn ↑{input} ↓{output}',
    'status.turnEmpty': 'Turn —',
    'status.total': 'Total ↑{input} ↓{output}',
    'status.contextTitle': 'Context {used} / {window} tokens',
    'status.context': 'Context',
    'status.contextAria': 'Context usage',
    'status.collapseAria': 'Collapse status bar details',
    'status.expandAria': 'Expand status bar details',
    'status.collapseTitle': 'Collapse status bar',
    'status.collapse': 'Less',
    'status.details': 'Details',

    // ApprovalCard
    'approval.title': 'Permission request',
    'approval.settled.allow': 'Allowed',
    'approval.settled.allowAlways': 'Allowed (always)',
    'approval.settled.deny': 'Denied',
    'approval.settled.settled': 'Handled',
    'approval.genericRuleHint': 'Future calls of this kind will be allowed automatically',
    'approval.waiting': 'Waiting for your confirmation',
    'approval.feedback': 'Feedback:',
    'approval.allowOnce': 'Allow once',
    'approval.allowAlways': 'Always allow',
    'approval.deny': 'Deny',
    'approval.rememberAfter': 'Always allowing will remember:',
    'approval.rejectLabel': 'Tell the model what to change (optional)',
    'approval.rejectPlaceholder': 'e.g. Don’t edit this file; run a read-only check instead',
    'approval.confirmDeny': 'Confirm deny',

    // QuestionCard
    'question.defaultHeader': 'Question {index}',
    'question.headerSubmitted': 'Answers submitted',
    'question.headerWaiting': 'Your answer is needed',
    'question.subSubmitted': 'The answers below were submitted with the conversation',
    'question.subCount': '{count} questions · Submitted as a group; partial submission isn’t possible',
    'question.submitted': 'Submitted',
    'question.pending': 'Awaiting answer',
    'question.other': 'Other',
    'question.otherPlaceholder': 'Enter another answer…',
    'question.otherAria': 'Other answer',
    'question.answerPlaceholder': 'Enter your answer…',
    'question.unanswered': 'Not answered',
    'question.historyMissing': 'Answer not recorded in history',
    'question.submittedAnswersAria': 'Submitted answers',
    'question.readOnlyNote': 'Read-only',
    'question.answeredCount': 'Answered {answered}/{total}',
    'question.sendFailed': 'Could not send the answer. Check your connection and try again.',

    // Composer
    'composer.placeholder': 'Say something to mewcode… (/ for commands)',
    'composer.placeholderDisabled': 'Disconnected. You can send again once reconnected…',
    'composer.inputAria': 'Message input',
    'composer.attachAria': 'Add attachments',
    'composer.attachTitle':
      'Add attachments (any file, paste, or drag; up to {imageMax} images at 5 MB each; up to {fileMax} files at 20 MB each)',
    'composer.selectAttachment': 'Choose attachments',
    'composer.planMode': 'Plan mode',
    'composer.planTitle': 'Plan mode. Selecting an approval mode exits plan mode.',
    'composer.permToggleTitle': 'Switch approval mode',
    'composer.permMenuAria': 'Approval mode',
    'composer.permDefaultLabel': 'Read-only',
    'composer.permDefaultDesc': 'Read files; edits or external actions require your approval',
    'composer.permAcceptLabel': 'Edit in workspace',
    'composer.permAcceptDesc':
      'File tools are limited to the current workspace; writes outside it require your approval. Shell commands run under your system account without sandbox limits.',
    'composer.permBypassLabel': 'Full access',
    'composer.permBypassDesc': 'Run under your system account; no file or network sandbox',
    'composer.recommended': 'Recommended',
    'composer.commandMenuAria': 'Command suggestions',
    'composer.commandFoot': '↑↓ to navigate · Enter / Tab to apply · Esc to close',
    'composer.commandEmpty': 'Type / to invoke a command · No commands available',
    'composer.commandNoMatch': 'No commands match “{query}”',
    'composer.commandEmptyFoot': 'Enter sends raw text · Esc to close',
    'composer.resizeAria': 'Drag to resize the input box',
    'composer.mentionAria': 'File suggestions',
    'composer.mentionLoading': 'Searching…',
    'composer.mentionError': 'File search failed. Press Esc to close.',
    'composer.mentionEmpty': 'No matching files',
    'composer.imagesTitle': 'Images',
    'composer.viewLarge': 'View image',
    'composer.viewLargeNamed': 'View image: {name}',
    'composer.viewLargeTitle': 'Click to view the image',
    'composer.imagePreview': 'Image preview',
    'composer.imagePreviewNamed': 'Image preview: {name}',
    'composer.imagePreviewIndexed': 'Image preview {index}',
    'composer.removeImage': 'Remove image',
    'composer.filesTitle': 'Files',
    'composer.removeFile': 'Remove file',
    'composer.closeImageError': 'Dismiss image error',
    'composer.dropHint': 'Drop to attach files',
    'composer.subagentsOffTitle': 'Subagents and team tools are off. Enable them in the model menu.',
    'composer.subagentsOffChip': 'Subagents off',
    'composer.currentModelTitle': 'Current model: {model}',
    'composer.selectModel': 'Select model',
    'composer.reasoningBadge': 'Reasoning {level}',
    'composer.reasoningBadgeTitle': 'Reasoning effort: {level}',
    'composer.stop': 'Stop',
    'composer.stopping': 'Stopping…',
    'composer.send': 'Send',
    'composer.modelSearchPlaceholder': 'Search models or providers…',
    'composer.modelSearchAria': 'Search models or providers',
    'composer.clearSearch': 'Clear search',
    'composer.modelListAria': 'Model list',
    'composer.modelNoMatch': 'No matching models',
    'composer.modelEmpty': 'No models available yet. Configure a model service in Settings.',
    'composer.contextWindowTitle': 'Context window {tokens} tokens',
    'composer.favoriteRemove': 'Remove {model} from favorites',
    'composer.favoriteAdd': 'Add {model} to favorites',
    'composer.favoriteRemoveTitle': 'Remove from favorites',
    'composer.favoriteAddTitle': 'Add to favorites',
    'composer.reasoningRowTitle':
      'Only applies to models/APIs that support reasoning effort; reasoning_effort is not sent by default',
    'composer.reasoningLabel': 'Reasoning effort',
    'composer.reasoningDefault': 'Default',
    'composer.reasoningLow': 'Low',
    'composer.reasoningMedium': 'Medium',
    'composer.reasoningHigh': 'High',
    'composer.reasoningDefaultTitle':
      'Follow the model/provider default (do not send reasoning_effort)',
    'composer.reasoningSendTitle': 'Send reasoning_effort: {value}',
    'composer.subagentsStreamingTitle': 'The change takes effect on the next tool call',
    'composer.subagentsTitle': 'Subagents',
    'composer.subagentsDesc': 'Let the main agent dispatch subtasks and collaborate with a team',
    'composer.subagentsOn': 'On',
    'composer.subagentsOff': 'Off',
    'composer.configureModel': 'Configure models ›',
    'composer.providerFallback': 'Current service',
    'composer.lightboxAria': 'Image preview',
    'composer.lightboxClose': 'Close image preview',
    'composer.lightboxPrev': 'Previous',
    'composer.lightboxNext': 'Next',
    'composer.lightboxPrevAria': 'Previous image',
    'composer.lightboxNextAria': 'Next image',
    'composer.errorTooManyImages': 'You can add up to {max} images per message',
    'composer.errorImageTooLarge': 'Image too large{name} ({size}; max 5 MB per image)',
    'composer.errorImageRead': 'Failed to read image{name}',
    'composer.errorTooManyFiles': 'You can add up to {max} files per message',
    'composer.errorFileTooLarge': 'File too large: {name} ({size}; max 20 MB per file)',
    'composer.errorFileRead': 'Failed to read file: {name}',
    'composer.errorNameSuffix': ': {name}',
    'composer.errorSeparator': '; ',
    'composer.unnamedFile': 'Unnamed file',
  },
};

/** 词典只读引用（供测试/工具查表；运行时请用 translate/t）。 */
export const DICTIONARIES: Readonly<Record<Lang, Readonly<Record<string, string>>>> = dict;

function applyDocumentLang(lang: Lang): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
}

function interpolate(template: string, vars?: Vars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = vars[name];
    return value === undefined || value === null ? match : String(value);
  });
}

/** 纯翻译：按指定语言查词典；en 缺失回退 zh，再回退 key 本身。 */
export function translate(lang: Lang, key: string, vars?: Vars): string {
  const table = dict[lang] ?? dict.zh;
  const template = table[key] ?? dict.zh[key] ?? key;
  return interpolate(template, vars);
}

/** 当前界面语言（读取 prefs.language）。 */
export function getLang(): Lang {
  return getPrefs().language;
}

/** 纯函数翻译入口：默认读取当前 prefs 语言，也可显式传入 lang。 */
export function t(key: string, vars?: Vars, lang: Lang = getLang()): string {
  return translate(lang, key, vars);
}

/** 切换界面语言：写入 prefs（localStorage）并同步 <html lang>。 */
export function setLang(lang: Lang): void {
  const next: Lang = lang === 'en' ? 'en' : 'zh';
  setPref('language', next);
  applyDocumentLang(next);
}

export interface I18n {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: Translate;
}

/**
 * React 入口：订阅 prefs.language，语言切换后已挂载组件立即重渲染；
 * 同时把当前语言同步到 <html lang>（覆盖持久化语言在启动时的首次挂载）。
 */
export function useI18n(): I18n {
  const prefs = usePrefs();
  const lang: Lang = prefs.language;
  useEffect(() => {
    applyDocumentLang(lang);
  }, [lang]);
  const changeLang = useCallback((next: Lang) => {
    setLang(next);
  }, []);
  const translateFn = useCallback<Translate>(
    (key, vars) => translate(lang, key, vars),
    [lang],
  );
  return { lang, setLang: changeLang, t: translateFn };
}
