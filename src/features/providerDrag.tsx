import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DraggableSyntheticListeners,
} from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS as DndCss } from '@dnd-kit/utilities';
import {
  createContext,
  forwardRef,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { GripVertical } from 'lucide-react';

type HandleApi = {
  setActivatorNodeRef: (element: HTMLElement | null) => void;
  listeners: DraggableSyntheticListeners;
};

const HandleContext = createContext<HandleApi | null>(null);

function useProviderDragHandle() {
  return useContext(HandleContext);
}

export function ProviderDragGrip({
  disabled = false,
  label,
  onKeyDown,
}: {
  disabled?: boolean;
  label: string;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const api = useProviderDragHandle();
  return (
    <button
      type="button"
      data-drag-handle=""
      draggable={false}
      disabled={disabled}
      aria-label={label}
      aria-keyshortcuts="ArrowUp ArrowDown Home"
      title="拖动排序"
      ref={api?.setActivatorNodeRef}
      onPointerDown={(event) => {
        const start = api?.listeners?.onPointerDown;
        if (typeof start === 'function') start(event as ReactPointerEvent<Element>);
      }}
      onDragStart={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDown={onKeyDown}
      className="flex size-7 shrink-0 cursor-grab touch-none select-none items-center justify-center rounded text-ink-muted [-webkit-user-drag:none] hover:bg-subtle hover:text-ink focus-visible:outline-2 focus-visible:outline-accent active:cursor-grabbing disabled:opacity-40"
    >
      <GripVertical className="pointer-events-none" size={15} />
    </button>
  );
}

export function SortableProviderItem({
  id,
  disabled = false,
  style,
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { id: string; disabled?: boolean }) {
  const { listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id, disabled });
  const api = useMemo<HandleApi>(
    () => ({ setActivatorNodeRef, listeners }),
    [setActivatorNodeRef, listeners],
  );
  return (
    <HandleContext.Provider value={api}>
      <div
        ref={setNodeRef}
        className={className}
        style={{
          ...style,
          transform: DndCss.Transform.toString(transform),
          transition: isDragging ? 'none' : transition,
          opacity: isDragging ? 0.45 : style?.opacity,
        }}
        {...rest}
      >
        {children}
      </div>
    </HandleContext.Provider>
  );
}

const ProviderDragGhost = memo(
  forwardRef(function ProviderDragGhost({ id }: { id: string }, ref: Ref<HTMLDivElement>) {
    const hostRef = useRef<HTMLDivElement | null>(null);
    useLayoutEffect(() => {
      const source = document.querySelector<HTMLElement>(
        `[data-provider-id="${globalThis.CSS.escape(id)}"]`,
      );
      const host = hostRef.current;
      if (!source || !host) return;
      const bounds = source.getBoundingClientRect();
      const ghost = source.cloneNode(true) as HTMLElement;
      ghost.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));
      ghost.removeAttribute('data-provider-id');
      ghost.removeAttribute('role');
      ghost.draggable = false;
      ghost.setAttribute('data-drag-ghost', 'provider');
      ghost.setAttribute('aria-hidden', 'true');
      ghost.inert = true;
      ghost.style.width = `${bounds.width}px`;
      ghost.style.height = `${bounds.height || source.offsetHeight}px`;
      ghost.style.margin = '0';
      ghost.style.opacity = '1';
      ghost.style.transform = 'none';
      ghost.style.transition = 'none';
      ghost.style.filter = 'none';
      ghost.style.backdropFilter = 'none';
      ghost.style.setProperty('-webkit-backdrop-filter', 'none');
      ghost.style.boxShadow = '0 12px 28px rgba(15, 23, 42, 0.18)';
      const cardBackground = getComputedStyle(source).backgroundColor;
      ghost.style.backgroundColor =
        cardBackground && cardBackground !== 'rgba(0, 0, 0, 0)' && cardBackground !== 'transparent'
          ? cardBackground
          : '#ffffff';
      host.replaceChildren(ghost);
    }, [id]);
    return (
      <div
        ref={(node) => {
          hostRef.current = node;
          if (typeof ref === 'function') ref(node);
          else if (ref) ref.current = node;
        }}
      />
    );
  }),
);

export function ProviderDragList({
  ids,
  names,
  disabled = false,
  onReorder,
  children,
}: {
  ids: string[];
  names: Record<string, string>;
  disabled?: boolean;
  onReorder: (activeId: string, overId: string, after: boolean) => void;
  children: ReactNode;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const [activeId, setActiveId] = useState<string | null>(null);
  useEffect(() => {
    if (activeId) {
      document.body.dataset.dragging = 'true';
    } else {
      delete document.body.dataset.dragging;
    }
    return () => {
      delete document.body.dataset.dragging;
    };
  }, [activeId]);
  const label = (id: string | number) => names[String(id)] || '服务';
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      autoScroll={false}
      onDragStart={(event) => setActiveId(String(event.active.id))}
      onDragCancel={() => setActiveId(null)}
      accessibility={{
        announcements: {
          onDragStart({ active }) {
            return `已抓取${label(active.id)}`;
          },
          onDragOver({ over }) {
            return over ? `移到${label(over.id)}附近` : undefined;
          },
          onDragEnd({ over }) {
            return over ? '已放下' : '已取消拖拽';
          },
          onDragCancel() {
            return '已取消拖拽';
          },
        },
        screenReaderInstructions: {
          draggable: '按住握柄拖动可以调整顺序。',
        },
      }}
      onDragEnd={(event: DragEndEvent) => {
        const overId = event.over ? String(event.over.id) : null;
        const draggedId = String(event.active.id);
        setActiveId(null);
        if (!overId || overId === draggedId) return;
        const oldIndex = ids.indexOf(draggedId);
        const newIndex = ids.indexOf(overId);
        if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
        onReorder(draggedId, overId, newIndex > oldIndex);
      }}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy} disabled={disabled}>
        {children}
      </SortableContext>
      <DragOverlay dropAnimation={null} zIndex={1000} style={{ pointerEvents: 'none' }}>
        {activeId ? <ProviderDragGhost key={activeId} id={activeId} /> : null}
      </DragOverlay>
    </DndContext>
  );
}
