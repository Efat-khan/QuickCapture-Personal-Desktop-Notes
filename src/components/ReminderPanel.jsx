import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Bell, Check, Pencil, Plus, Trash2 } from 'lucide-react';
import { describeReminderTime, fromInputValues, minutesFromNow, toInputValues, tomorrowAt } from '../lib/reminderTime.js';
import { toDayKey } from '../lib/day.js';

const api = window.quickCapture;

const PRESETS = [
  { label: 'In 15 min', time: () => minutesFromNow(15) },
  { label: 'In 1 hour', time: () => minutesFromNow(60) },
  { label: 'Tomorrow 9:00', time: () => tomorrowAt(9) },
];

const FILTERS = [
  { key: 'open', label: 'Upcoming' },
  { key: 'done', label: 'Done' },
];

function ReminderItem({ reminder, now, editing, onToggle, onEdit, onDelete }) {
  const done = reminder.done_at !== null;
  const due = !done && Date.parse(reminder.remind_at) <= now;

  return (
    <li className={`todo-item reminder-item ${done ? 'done' : ''} ${due ? 'due' : ''} ${editing ? 'editing' : ''}`}>
      <button
        className="todo-check"
        role="checkbox"
        aria-checked={done}
        aria-label={done ? `Mark "${reminder.text}" as not done` : `Mark "${reminder.text}" as done`}
        onClick={() => onToggle(reminder)}
      >
        {done && <Check size={12} strokeWidth={3} />}
      </button>
      <div className="reminder-body">
        <span className="todo-text">{reminder.text}</span>
        <span className="reminder-when">
          {due && <strong>Due · </strong>}
          {describeReminderTime(reminder.remind_at)}
        </span>
      </div>
      <div className="todo-tools">
        <button className="rec-tool" onClick={() => onEdit(reminder)} title="Edit or reschedule" aria-label="Edit reminder">
          <Pencil size={13} />
        </button>
        <button className="rec-tool danger" onClick={() => onDelete(reminder)} title="Delete" aria-label="Delete reminder">
          <Trash2 size={13} />
        </button>
      </div>
    </li>
  );
}

/** Create and manage reminders for a specific date and time. Loads and saves its own data. */
export function ReminderPanel({ notify, onClose }) {
  const [items, setItems] = useState(null);
  const [loadedAt, setLoadedAt] = useState(0); // decides which reminders are shown as due
  const [filter, setFilter] = useState('open');
  const [text, setText] = useState('');
  const [when, setWhen] = useState(() => toInputValues(minutesFromNow(60)));
  const [editing, setEditing] = useState(null); // the reminder loaded into the form, or null when adding
  const [saving, setSaving] = useState(false);
  const textRef = useRef(null);

  const load = useCallback(
    () =>
      api.reminders
        .list()
        .then((list) => {
          setItems(list);
          setLoadedAt(Date.now());
        })
        .catch((error) => notify(`Could not load reminders: ${error.message}`, 'error')),
    [notify]
  );

  // The main process announces every change, including a reminder becoming due while this is open.
  useEffect(() => {
    load();
    return api.reminders.onChanged(load);
  }, [load]);

  const resetForm = () => {
    setEditing(null);
    setText('');
    setWhen(toInputValues(minutesFromNow(60)));
  };

  const startEditing = (reminder) => {
    setEditing(reminder);
    setText(reminder.text);
    setWhen(toInputValues(new Date(reminder.remind_at)));
    textRef.current?.focus();
  };

  const save = async (event) => {
    event.preventDefault();
    if (saving) return;
    if (!text.trim()) {
      notify('Write what to remind you about', 'error');
      textRef.current?.focus();
      return;
    }
    const date = fromInputValues(when.date, when.time);
    if (!date) {
      notify('Pick a date and time', 'error');
      return;
    }
    // Renaming a reminder that is already due or done keeps its old time, so only a new time is checked.
    const original = editing ? toInputValues(new Date(editing.remind_at)) : null;
    const timeChanged = !original || original.date !== when.date || original.time !== when.time;
    if (timeChanged && date.getTime() <= Date.now()) {
      notify('Pick a time in the future', 'error');
      return;
    }

    setSaving(true);
    try {
      if (editing) {
        await api.reminders.update(editing.id, { text, remindAt: timeChanged ? date.toISOString() : undefined });
      } else {
        await api.reminders.create(text, date.toISOString());
      }
      notify(`Reminder set: ${describeReminderTime(timeChanged ? date : editing.remind_at)}`);
      if (timeChanged) setFilter('open');
      resetForm();
      textRef.current?.focus();
    } catch (error) {
      notify(`Could not save reminder: ${error.message}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  const toggleDone = async (reminder) => {
    try {
      await api.reminders.update(reminder.id, { done: reminder.done_at === null });
    } catch (error) {
      notify(`Could not update reminder: ${error.message}`, 'error');
    }
  };

  const remove = async (reminder) => {
    if (!window.confirm(`Delete the reminder "${reminder.text}"?`)) return;
    try {
      await api.reminders.delete(reminder.id);
      if (editing?.id === reminder.id) resetForm();
    } catch (error) {
      notify(`Could not delete reminder: ${error.message}`, 'error');
    }
  };

  const open = (items ?? []).filter((item) => item.done_at === null);
  const done = (items ?? []).filter((item) => item.done_at !== null);
  const visible = filter === 'done' ? done : open;
  const counts = { open: open.length, done: done.length };

  return (
    <div className="panel todo-panel">
      <header className="todo-header drag-region">
        <span className="editor-icon">
          <Bell size={14} />
        </span>
        <h2>Reminders</h2>
      </header>

      <form className="reminder-form" onSubmit={save} noValidate>
        <input
          ref={textRef}
          className="field"
          placeholder="Remind me to…"
          value={text}
          maxLength={500}
          autoFocus
          aria-label="Reminder"
          onChange={(event) => setText(event.target.value)}
        />
        <div className="reminder-when-row">
          <input
            className="field"
            type="date"
            value={when.date}
            min={toDayKey()}
            aria-label="Date"
            onChange={(event) => setWhen((previous) => ({ ...previous, date: event.target.value }))}
          />
          <input
            className="field"
            type="time"
            value={when.time}
            aria-label="Time"
            onChange={(event) => setWhen((previous) => ({ ...previous, time: event.target.value }))}
          />
        </div>
        <div className="reminder-presets">
          {PRESETS.map(({ label, time }) => (
            <button key={label} type="button" className="todo-filter" onClick={() => setWhen(toInputValues(time()))}>
              {label}
            </button>
          ))}
        </div>
        <div className="actions-row">
          {editing && (
            <button type="button" className="ghost" onClick={resetForm}>
              Cancel edit
            </button>
          )}
          <button className="primary reminder-save" type="submit" disabled={saving}>
            {editing ? <Check size={14} /> : <Plus size={14} />}
            {editing ? 'Save changes' : 'Set reminder'}
          </button>
        </div>
      </form>

      <div className="todo-filters" role="tablist" aria-label="Show reminders">
        {FILTERS.map(({ key, label }) => (
          <button
            key={key}
            role="tab"
            aria-selected={filter === key}
            className={`todo-filter ${filter === key ? 'active' : ''}`}
            onClick={() => setFilter(key)}
          >
            {label}
            <span className="todo-filter-count">{counts[key]}</span>
          </button>
        ))}
      </div>

      <ul className="todo-list">
        {items !== null && visible.length === 0 && (
          <li className="todo-empty">{filter === 'done' ? 'No finished reminders yet.' : 'No upcoming reminders.'}</li>
        )}
        {visible.map((reminder) => (
          <ReminderItem
            key={reminder.id}
            reminder={reminder}
            now={loadedAt}
            editing={editing?.id === reminder.id}
            onToggle={toggleDone}
            onEdit={startEditing}
            onDelete={remove}
          />
        ))}
      </ul>

      <div className="actions-row">
        <button className="ghost back-btn" onClick={onClose} title="Back to the widget (Esc)">
          <ArrowLeft size={14} /> Back
        </button>
      </div>
    </div>
  );
}
