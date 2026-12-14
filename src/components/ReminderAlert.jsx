import { useCallback, useEffect, useRef, useState } from 'react';
import { BellRing, Check, X } from 'lucide-react';
import '../App.css';
import { playChime } from '../lib/chime.js';
import { describeReminderTime, minutesFromNow, tomorrowAt } from '../lib/reminderTime.js';

const api = window.quickCapture;

const SNOOZE_OPTIONS = [
  { label: '10 min', time: () => minutesFromNow(10) },
  { label: '1 hour', time: () => minutesFromNow(60) },
  {
    label: 'Tomorrow',
    // Same time of day as the reminder was set for.
    time: (reminder) => {
      const original = new Date(reminder.remind_at);
      return tomorrowAt(original.getHours(), original.getMinutes());
    },
  },
];

/** Contents of the pop-up window that announces due reminders. The window closes once none are left. */
export function ReminderAlert() {
  const [items, setItems] = useState([]);
  const [error, setError] = useState(null);
  const announcedRef = useRef(new Set());

  const load = useCallback(
    () =>
      api.reminders
        .due()
        .then((list) => {
          setItems(list);
          // Chime once per reminder (and again if a snoozed one comes back).
          const keys = list.map((item) => `${item.id}@${item.remind_at}`);
          if (keys.some((key) => !announcedRef.current.has(key))) playChime();
          announcedRef.current = new Set(keys);
        })
        .catch((loadError) => setError(`Could not load reminders: ${loadError.message}`)),
    []
  );

  useEffect(() => {
    load();
    return api.reminders.onChanged(load);
  }, [load]);

  const update = async (reminder, patch) => {
    setError(null);
    try {
      await api.reminders.update(reminder.id, patch);
    } catch (updateError) {
      setError(`Could not update reminder: ${updateError.message}`);
    }
  };

  return (
    <div className="panel alert-panel">
      <header className="todo-header drag-region">
        <span className="editor-icon">
          <BellRing size={14} />
        </span>
        <h2>{items.length > 1 ? `${items.length} reminders` : 'Reminder'}</h2>
        <button
          className="rec-tool alert-close no-drag"
          onClick={() => window.close()}
          title="Close (stays in your reminders until marked done)"
          aria-label="Close"
        >
          <X size={14} />
        </button>
      </header>

      {error && <p className="error-text">{error}</p>}

      <ul className="todo-list" aria-live="assertive">
        {items.map((reminder) => (
          <li key={reminder.id} className="alert-item">
            <p>{reminder.text}</p>
            <span className="reminder-when">{describeReminderTime(reminder.remind_at)}</span>
            <div className="alert-actions">
              <button className="primary" onClick={() => update(reminder, { done: true })}>
                <Check size={13} /> Done
              </button>
              <span>Snooze</span>
              {SNOOZE_OPTIONS.map(({ label, time }) => (
                <button key={label} onClick={() => update(reminder, { remindAt: time(reminder).toISOString() })}>
                  {label}
                </button>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
