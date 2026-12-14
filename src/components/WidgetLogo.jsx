import { useRef } from 'react';
import { AudioLines } from 'lucide-react';

const api = window.quickCapture;
const DRAG_THRESHOLD_PX = 4;

/**
 * The widget's logo: click it to show or hide the features, drag it to move the widget.
 * Dragging is done by hand because Windows delivers no clicks to `-webkit-app-region: drag` elements.
 */
export function WidgetLogo({ expanded, badge, title, onToggle, onLayout }) {
  const pressRef = useRef(null); // pointer position while the mouse button is held down
  const draggedRef = useRef(false);

  const drag = (phase) =>
    api.app
      .dragWidget(phase)
      .then((layout) => layout && onLayout(layout))
      .catch(() => {});

  const press = (event) => {
    if (event.button !== 0) return;
    draggedRef.current = false;
    pressRef.current = { x: event.screenX, y: event.screenY };
    event.currentTarget.setPointerCapture(event.pointerId);
    drag('start');
  };

  const move = (event) => {
    const start = pressRef.current;
    if (!start) return;
    // A little hand movement during a click is not a drag.
    if (!draggedRef.current && Math.hypot(event.screenX - start.x, event.screenY - start.y) < DRAG_THRESHOLD_PX) return;
    draggedRef.current = true;
    drag('move');
  };

  const release = () => {
    if (!pressRef.current) return;
    pressRef.current = null;
    if (draggedRef.current) drag('end');
  };

  const click = () => {
    // Letting go after a drag also fires a click, which must not open the features.
    if (draggedRef.current) {
      draggedRef.current = false;
      return;
    }
    onToggle();
  };

  return (
    <button
      type="button"
      className="pill-logo no-drag"
      title={title}
      aria-label={title}
      aria-expanded={expanded}
      onPointerDown={press}
      onPointerMove={move}
      onPointerUp={release}
      onPointerCancel={release}
      onLostPointerCapture={release}
      onClick={click}
    >
      <AudioLines size={expanded ? 14 : 20} />
      {badge && <span className={`pill-badge ${badge.due ? 'due' : ''}`}>{badge.count > 99 ? '99+' : badge.count}</span>}
    </button>
  );
}
