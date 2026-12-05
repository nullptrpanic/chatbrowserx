import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

export interface CompactSelectOption<T extends string> {
  readonly value: T;
  readonly label: string;
  readonly tone?: 'default' | 'danger';
}

export interface CompactSelectProps<T extends string> {
  readonly value: T;
  readonly options: readonly CompactSelectOption<T>[];
  readonly label: string;
  readonly onChange: (value: T) => void;
}

/** Custom Graphite-styled compact dropdown replacing bulky native OS `<select>` elements. */
export function CompactSelect<T extends string>({
  value,
  options,
  label,
  onChange,
}: CompactSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listboxId = useId();
  const selected = options.find((option) => option.value === value) ?? options[0];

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
    <div className="headers-select" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`headers-select-trigger${selected.tone === 'danger' ? ' is-danger' : ''}${open ? ' is-open' : ''}`}
        aria-label={label}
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
        <span className="headers-select-value">{selected.label}</span>
        <ChevronDown
          className="headers-select-chevron"
          size={11}
          strokeWidth={2}
          aria-hidden="true"
        />
      </button>
      {open ? (
        <div id={listboxId} role="listbox" aria-label={label} className="headers-select-menu">
          {options.map((option) => {
            const isSelected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`headers-select-option${option.tone === 'danger' ? ' is-danger' : ''}${isSelected ? ' is-selected' : ''}`}
                onClick={() => {
                  setOpen(false);
                  if (option.value !== value) onChange(option.value);
                  triggerRef.current?.focus();
                }}
              >
                <span>{option.label}</span>
                {isSelected ? <Check size={12} strokeWidth={2} aria-hidden="true" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
