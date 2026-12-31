import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';

const searchKey = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();

export function SearchableSelect({ id, 'aria-describedby': describedBy, options, value, onChange, disabled = false,
  name, placeholder, required = false }: {
  id?: string; 'aria-describedby'?: string; options: { value: string; label: string }[];
  value: string; onChange: (value: string) => void; disabled?: boolean;
  name: string; placeholder: string; required?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(-1);
  const needle = searchKey(query);
  const matches = options.filter(option => searchKey(option.label).includes(needle));
  if (needle) {
    const rank = (label: string) => searchKey(label).replace(/\s+\(\d+\)$/, '') === needle ? 0
      : searchKey(label).startsWith(needle) ? 1 : 2;
    matches.sort((left, right) => rank(left.label) - rank(right.label));
  }
  const selected = options.find(option => option.value === value)?.label || '';
  const show = () => { setOpen(true); setQuery(''); setActive(-1); };
  const close = () => { setOpen(false); setQuery(''); setActive(-1); };
  const choose = (next: string) => {
    if (input.current?.form && next !== value) input.current.form.dataset.dirty = 'true';
    onChange(next); close(); input.current?.focus();
  };
  useEffect(() => {
    input.current?.setCustomValidity(required && !selected ? `Select a ${name.toLowerCase()} from the list.` : '');
  }, [required, selected, name]);
  useEffect(() => { setActive(-1); }, [options]);
  useEffect(() => { if (disabled) { setOpen(false); setQuery(''); setActive(-1); } }, [disabled]);
  useEffect(() => {
    if (open && active >= 0) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, active, listId]);
  return <div className="city-picker country-filter">
    <input ref={input} id={id} aria-describedby={describedBy} role="combobox" autoComplete="off"
      aria-autocomplete="list" aria-expanded={open} aria-controls={open ? listId : undefined}
      aria-activedescendant={open && matches[active] ? `${listId}-${active}` : undefined}
      disabled={disabled} aria-required={required} maxLength={200} placeholder={placeholder} value={open ? query : selected}
      onFocus={show} onClick={() => { if (!open) show(); }} onBlur={close}
      onChange={event => { event.stopPropagation(); setQuery(event.target.value); setOpen(true); setActive(-1); }}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const count = open ? matches.length : options.length;
          if (!open) show();
          setActive(index => !count ? -1 : event.key === 'ArrowDown' ? (index + 1) % count
            : index < 0 ? count - 1 : (index - 1 + count) % count);
        } else if (event.key === 'Enter' && open) {
          event.preventDefault();
          const option = matches[active] || (matches.length === 1 ? matches[0] : undefined);
          if (option) choose(option.value);
        } else if (event.key === 'Escape' && open) {
          event.preventDefault(); event.stopPropagation(); close();
        }
      }} />
    <button type="button" className="city-picker-toggle" tabIndex={-1} disabled={disabled}
      aria-label={`Toggle ${name.toLowerCase()} options`} aria-expanded={open} onPointerDown={event => event.preventDefault()}
      onClick={() => { const next = !open; input.current?.focus(); if (next) show(); else close(); }}>
      <ChevronDown size={16} aria-hidden="true" />
    </button>
    {open && <div className="city-picker-menu">
      <div id={listId} role="listbox" aria-label={`${name} options`} className="city-picker-options"
        onMouseDown={event => event.preventDefault()}>
        {matches.map((option, index) => <button key={option.value} id={`${listId}-${index}`} type="button"
          role="option" value={option.value} tabIndex={-1} aria-selected={option.value === value}
          className={index === active ? 'active' : ''} onPointerMove={() => setActive(index)}
          onPointerDown={event => event.preventDefault()} onClick={() => choose(option.value)}>{option.label}</button>)}
      </div>
      {!matches.length && <p role="status">{name === 'Country' ? 'No countries match. Try another spelling.' : 'No matches. Try another search.'}</p>}
    </div>}
  </div>;
}
