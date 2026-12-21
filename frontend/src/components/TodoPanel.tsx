/**
 * 待办面板（spec B4：只读）。用户不能在这里改状态，避免与模型认知不一致；
 * 唯一动作是"让 AI 更新"——把焦点带回输入框，由用户自己告诉模型改什么。
 */
import { Check, ListTodo, Sparkles } from 'lucide-react';
import { useSessionStore } from '../stores/session';
import type { TodoItem } from '../types/protocol';

const STATUS_LABEL: Record<TodoItem['status'], string> = {
  completed: '已完成',
  in_progress: '进行中',
  pending: '待办',
};

export function TodoPanel(props: { onRequestUpdate?: () => void }) {
  const todos = useSessionStore((s) => s.todos);
  if (todos.length === 0) return null;

  const done = todos.filter((t) => t.status === 'completed').length;
  const total = todos.length;
  const pct = Math.round((done / total) * 100);
  const tone = done === total ? 'done' : done > 0 ? 'progress' : 'idle';

  return (
    <section className="mew-todo" data-testid="todo-panel" aria-label="待办">
      <header className="mew-todo-head">
        <span className="mew-todo-glyph" aria-hidden="true">
          <ListTodo size={14} strokeWidth={1.9} />
        </span>
        <span className="mew-todo-title">待办</span>
        <span className="mew-todo-count" data-testid="todo-count" data-tone={tone}>
          {done}/{total}
        </span>
      </header>

      <div className="mew-todo-progress" aria-hidden="true">
        <span className="mew-todo-progress-fill" style={{ width: `${pct}%` }} />
      </div>

      <ul className="mew-todo-list">
        {todos.map((item) => (
          <li
            className="mew-todo-item"
            key={item.id || item.content}
            data-testid="todo-item"
            data-status={item.status}
          >
            <span className="mew-todo-mark" role="img" aria-label={STATUS_LABEL[item.status]}>
              {item.status === 'completed' && <Check size={11} strokeWidth={2.8} aria-hidden="true" />}
              {item.status === 'in_progress' && <span className="mew-todo-pip" aria-hidden="true" />}
            </span>
            <span className="mew-todo-text">{item.content}</span>
          </li>
        ))}
      </ul>

      <button
        type="button"
        className="mew-todo-update"
        data-testid="todo-request-update"
        onClick={() => props.onRequestUpdate?.()}
      >
        <Sparkles size={13} strokeWidth={1.9} aria-hidden="true" />
        <span>请求模型更新</span>
      </button>
    </section>
  );
}
