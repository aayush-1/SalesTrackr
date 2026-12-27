import type { ReactNode } from 'react';

function webLink(value: string) {
  let end = value.length;
  const unmatched = new Map(['()', '[]', '{}'].map(pair =>
    [pair[1], value.split(pair[1]).length - value.split(pair[0]).length]));
  while (end > 0) {
    const last = value[end - 1];
    if (/[.,;:!?]/.test(last)) end--;
    else if ((unmatched.get(last) || 0) > 0) {
      unmatched.set(last, unmatched.get(last)! - 1);
      end--;
    } else break;
  }
  const label = value.slice(0, end);
  try {
    const url = new URL(/^www\./i.test(label) ? `https://${label}` : label);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return null;
    return { label, href: url.href };
  } catch {
    return null;
  }
}

export function LinkedNotes({ text }: { text: string }) {
  const content: ReactNode[] = [];
  let position = 0;
  for (const match of text.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"'\u2018\u2019\u201c\u201d]+/gi)) {
    content.push(text.slice(position, match.index));
    const link = webLink(match[0]);
    if (link) {
      content.push(<a key={match.index} href={link.href} target="_blank" rel="noopener noreferrer"
        aria-label={`${link.label} (opens in a new tab)`}>{link.label}</a>, match[0].slice(link.label.length));
    } else content.push(match[0]);
    position = match.index + match[0].length;
  }
  content.push(text.slice(position));
  return <>{content}</>;
}
