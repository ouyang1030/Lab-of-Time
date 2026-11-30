import type { Item, Member } from './model';
import { TYPE_LABELS } from './model.ts';

/** Every query word may match any searchable field, independent of calendar dates. */
export function matchesSearch(item: Item, members: Member[], query: string): boolean {
  const words = query.normalize('NFKC').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const owner = members.find(member => member.id === item.ownerId);
  // Bookings have no visible status or priority.
  const progress = item.type === 'lab_pc' ? [] : [item.status, item.priority];
  const text = [item.title, item.description, item.location, item.url, item.date, TYPE_LABELS[item.type],
    ...progress, owner?.name ?? ''].join(' ').normalize('NFKC').toLocaleLowerCase();
  return words.every(word => text.includes(word));
}
