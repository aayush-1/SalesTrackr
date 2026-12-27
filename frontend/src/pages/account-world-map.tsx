import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Maximize2, Minus, Plus } from 'lucide-react';
import source from '@svg-maps/world';
import type { AccountCountry } from './account-countries';
import { countryKey, type CountryCatalog } from './account-country-names';

const world = source as { viewBox: string; locations: { id: string; name: string; path: string }[] };
const locationKeys = (location: typeof world.locations[number], catalog: CountryCatalog) =>
  [countryKey(catalog.mapCountries[location.id] || location.name, catalog)];

export default function AccountWorldMap({ countries, catalog, selected, onSelect }: {
  countries: AccountCountry[]; catalog: CountryCatalog; selected: string | null; onSelect: (country: string) => void;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const patternId = `map-dots-${useId().replace(/:/g, '')}`;
  const [hovered, setHovered] = useState<{ name: string; count: number } | null>(null);
  const [zoom, setZoom] = useState(1), [center, setCenter] = useState({ x: 505, y: 333 });
  const drag = useRef<{ id: number; x: number; y: number; origin: typeof center; scale: number } | null>(null);
  const moved = useRef(false);
  const [markers, setMarkers] = useState<{ id: string; x: number; y: number; country: AccountCountry; approximate?: boolean }[]>([]);
  const lookup = useMemo(() => new Map(countries.filter(country => country.key && country.count).map(country => [country.key, country])), [countries]);
  const locationCountries = useMemo(() => new Map(world.locations.map(location => [location.id,
    locationKeys(location, catalog).map(key => lookup.get(key)).find(Boolean)])), [lookup, catalog]);
  const maximum = Math.max(1, ...countries.map(country => country.count));
  const mappedKeys = new Set([...world.locations.flatMap(location => locationKeys(location, catalog)),
    ...catalog.mapMarkers.map(marker => countryKey(marker.name, catalog))]);
  const unmapped = countries.filter(country => country.key && !mappedKeys.has(country.key));
  useLayoutEffect(() => {
    const pins: typeof markers = [];
    for (const location of world.locations) {
      const country = locationCountries.get(location.id);
      const path = svg.current?.querySelector<SVGPathElement>(`[data-world-country="${location.id}"]`);
      if (!country || !path) continue;
      const box = path.getBBox();
      if (box.width < 12 && box.height < 15) pins.push({ id: location.id, x: box.x + box.width / 2, y: box.y + box.height / 2, country });
    }
    for (const marker of catalog.mapMarkers) {
      const country = lookup.get(countryKey(marker.name, catalog));
      if (country) pins.push({ ...marker, country, approximate: true });
    }
    setMarkers(pins);
  }, [locationCountries, lookup, catalog]);
  useLayoutEffect(() => {
    const location = world.locations.find(location => locationCountries.get(location.id)?.key === selected);
    const path = location && svg.current?.querySelector<SVGPathElement>(`[data-world-country="${location.id}"]`);
    const box = path?.getBBox();
    const marker = markers.find(marker => marker.country.key === selected);
    setCenter(zoom > 1 && box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      : zoom > 1 && marker ? { x: marker.x, y: marker.y } : { x: 505, y: 333 });
  }, [selected, zoom, locationCountries, markers]);
  const small = new Set(markers.map(marker => marker.id));
  const keyboardSelect = (event: KeyboardEvent, country: AccountCountry) => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(country.key); }
  };
  return <div className="account-world-map">
    <div className="world-map-controls" aria-label="World map controls">
      <button type="button" aria-label="Zoom in world map" disabled={zoom >= 3} onClick={() => setZoom(value => Math.min(3, value + 0.5))}><Plus size={16} /></button>
      <button type="button" aria-label="Zoom out world map" disabled={zoom <= 1} onClick={() => setZoom(value => Math.max(1, value - 0.5))}><Minus size={16} /></button>
      <button type="button" aria-label="Reset world map zoom" onClick={() => setZoom(1)}><Maximize2 size={15} /></button>
    </div>
    <svg ref={svg} viewBox={world.viewBox} role="group" aria-label="World map of accounts"
      className={zoom > 1 ? 'account-world-svg zoomed' : 'account-world-svg'}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        moved.current = false;
        const scale = event.currentTarget.getScreenCTM()?.a;
        if (zoom <= 1 || !scale) return;
        (event.target as Element).setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: center, scale: scale * zoom };
      }}
      onPointerMove={event => {
        const start = drag.current;
        if (!start || start.id !== event.pointerId) return;
        const dx = event.clientX - start.x, dy = event.clientY - start.y;
        if (!moved.current && Math.hypot(dx, dy) < 5) return;
        moved.current = true;
        setHovered(null);
        const pan = (value: number, half: number) => Math.max(half / zoom, Math.min(2 * half - half / zoom, value));
        setCenter({ x: pan(start.origin.x - dx / start.scale, 505), y: pan(start.origin.y - dy / start.scale, 333) });
      }}
      onLostPointerCapture={event => { if (drag.current?.id === event.pointerId) drag.current = null; }}
      onClickCapture={event => { if (moved.current && event.detail) event.stopPropagation(); }}>
      <desc>Highlighted countries have accounts. Select one with a click, Enter or Space. The country dropdown is an alternative, including small territories and unrecognized country names.</desc>
      <defs><pattern id={patternId} width="24" height="24" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="0.7" fill="#89b7ac" opacity="0.18" /></pattern></defs>
      <rect width="1010" height="666" fill={`url(#${patternId})`} />
      <g className="world-map-shapes" transform={`translate(505 333) scale(${zoom}) translate(${-center.x} ${-center.y})`}>
        {world.locations.map(location => {
          const country = locationCountries.get(location.id);
          const active = !!country && country.key === selected;
          const intensity = country ? Math.log1p(country.count) / Math.log1p(maximum) : 0;
          const name = country?.name || catalog.mapCountries[location.id] || location.name;
          const label = `${name}: ${country?.count || 0} accounts`;
          return <path key={location.id} data-world-country={location.id} d={location.path}
            className={`world-country${country ? ' has-accounts' : ''}${active ? ' selected' : ''}`}
            style={{ fill: active ? '#ffdc94' : country ? `hsl(158, ${40 + intensity * 20}%, ${35 + intensity * 28}%)` : '#294942' }}
            vectorEffect="non-scaling-stroke" role={country && !small.has(location.id) ? 'button' : undefined}
            tabIndex={country && !small.has(location.id) ? 0 : undefined}
            aria-label={country && !small.has(location.id) ? label : undefined} aria-pressed={country && !small.has(location.id) ? active : undefined}
            onClick={() => { if (country) onSelect(country.key); }}
            onKeyDown={event => { if (country) keyboardSelect(event, country); }}
            onMouseEnter={() => setHovered({ name, count: country?.count || 0 })}
            onMouseLeave={() => setHovered(null)} onFocus={() => { if (country) setHovered(country); }} onBlur={() => setHovered(null)}>
            <title>{label}</title>
          </path>;
        })}
        {markers.map(marker => <g key={marker.id} className={`world-country-marker${marker.country.key === selected ? ' selected' : ''}`}
          role="button" tabIndex={0} aria-label={`${marker.country.name}: ${marker.country.count} accounts`} aria-pressed={marker.country.key === selected}
          onClick={() => onSelect(marker.country.key)} onKeyDown={event => keyboardSelect(event, marker.country)}
          onMouseEnter={() => setHovered(marker.country)} onMouseLeave={() => setHovered(null)}
          onFocus={() => setHovered(marker.country)} onBlur={() => setHovered(null)}>
          <circle cx={marker.x} cy={marker.y} r="10" /><text x={marker.x} y={marker.y + 3.5} textAnchor="middle" aria-hidden="true">{marker.country.count}</text>
          <title>{marker.country.name}: {marker.country.count} accounts{marker.approximate ? ' (approximate polar marker)' : ''}</title>
        </g>)}
      </g>
    </svg>
    {hovered && <div className="world-map-tooltip" aria-hidden="true"><strong>{hovered.name}</strong><span>{hovered.count} accounts{hovered.count ? ' - click to explore' : ' - no accounts yet'}</span></div>}
    <div className="world-map-legend"><span><i className="map-empty" />No accounts</span><span><i className="map-scale" />Fewer to more</span><span><i className="map-selected" />Selected</span></div>
    {!!unmapped.length && <p className="world-map-unmatched">{unmapped.length} country name(s) could not be placed on this map. They are still available in the dropdown.</p>}
    {markers.some(marker => marker.approximate) && <p className="world-map-attribution">Antarctica uses an approximate polar marker.</p>}
    <p className="world-map-attribution">Country-level counts, not plant locations. Map outlines: <a href="https://mapsvg.com/maps/world" target="_blank" rel="noreferrer">MapSVG</a> via SVG Maps, <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a>; colors and interaction adapted.</p>
  </div>;
}
