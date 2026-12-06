import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

export interface SelectMenuOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly tone?: 'default' | 'danger';
}

export interface SelectMenuProps<T extends string> {
  readonly id?: string | undefined;
  readonly value: T;
  readonly options: readonly SelectMenuOption<T>[];
  readonly label?: string | undefined;
  readonly labelledBy?: string | undefined;
  readonly variant?: 'compact' | 'field';
  readonly disabled?: boolean | undefined;
  readonly onChange: (value: T) => void;
}

/** Shared Graphite-styled custom dropdown replacing bulky native OS `<select>` menus. */
export function SelectMenu<T extends string>({
  id,
  value,
  options,
  label,
  labelledBy,
  variant = 'compact',
  disabled = false,
  onChange,
}: SelectMenuProps<T>) {
  const [open, setOpen] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listboxId = useId();
  const selected = options.find((option) => option.value === value) ?? options[0];

  useLayoutEffect(() => {
    if (!open || triggerRef.current === null) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    setOpenUp(spaceBelow < 180 && spaceAbove > spaceBelow);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: PointerEvent): void {
      const target = event.target;
      if (target instanceof Node && !rootRef.current?.contains(target)) {
        setOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  if (selected === undefined) return null;

  return (
    <div className={`cbx-select is-${variant}`} ref={rootRef}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        disabled={disabled}
        data-value={value}
        className={`cbx-select-trigger is-${variant}${selected.tone === 'danger' ? ' is-danger' : ''}${open ? ' is-open' : ''}`}
        aria-label={label}
        aria-labelledby={labelledBy}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const currentIndex = options.findIndex((option) => option.value === value);
            const delta = event.key === 'ArrowDown' ? 1 : -1;
            const next = options[(currentIndex + delta + options.length) % options.length];
            if (next !== undefined) onChange(next.value);
          }
        }}
      >
        <span className="cbx-select-value">{selected.label}</span>
        <ChevronDown
          className="cbx-select-chevron"
          size={variant === 'field' ? 14 : 11}
          strokeWidth={variant === 'field' ? 1.85 : 2}
          aria-hidden="true"
        />
      </button>
      {open ? (
        <div
          id={listboxId}
          role="listbox"
          aria-label={label}
          aria-labelledby={labelledBy}
          className={`cbx-select-menu is-${variant}${openUp ? ' is-up' : ''}`}
        >
          {options.map((option) => {
            const isSelected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`cbx-select-option${option.tone === 'danger' ? ' is-danger' : ''}${isSelected ? ' is-selected' : ''}`}
                onClick={() => {
                  setOpen(false);
                  if (option.value !== value) onChange(option.value);
                  triggerRef.current?.focus();
                }}
              >
                <span className="cbx-select-option-label">{option.label}</span>
                {isSelected ? <Check size={12} strokeWidth={2} aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
