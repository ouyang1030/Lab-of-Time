import type { Item } from './model';
type DateSpan = Pick<Item, 'date' | 'endDate' | 'allDay' | 'endTime'> & { type?: Item['type'] };
/** End dates are exclusive for all-day events; timed end instants are exclusive too. */
export function lastItemDate(item: DateSpan): string {
  const end = item.endDate || item.date;
  if (end > item.date && (item.allDay || (item.type !== 'milestone' && item.endTime === '00:00'))) {
    const d = new Date(`${end}T12:00:00Z`); d.setUTCDate(d.getUTCDate()-1);
    return d.toISOString().slice(0,10);
  }
  return end;
}
export function overlapsDates(item: DateSpan, start: string, end = start) {
  return item.date <= end && lastItemDate(item) >= start;
}
export function itemTimeLabel(item: Pick<Item,'date'|'endDate'|'allDay'|'time'|'endTime'|'type'>) {
  if (item.allDay) return lastItemDate(item) > item.date ? `All day · through ${lastItemDate(item)}` : 'All day';
  if (item.type === 'milestone') return item.endDate && item.endDate !== item.date ? `${item.endDate} ${item.time}` : item.time;
  if (!item.endTime) return item.time;
  return `${item.time} – ${item.endDate && item.endDate !== item.date ? item.endDate+' ' : ''}${item.endTime}`;
}
/** The slot an item takes as a PC booking: its visible time range, otherwise one hour from its start or due time. */
export function pcBookingSlot(item: Pick<Item,'date'|'endDate'|'allDay'|'time'|'endTime'|'type'>) {
  const time = item.time || '09:00';
  const endDate = item.endDate || item.date;
  // Milestones and all-day items can store an end time that the form never shows.
  const endTime = item.allDay || item.type === 'milestone' ? '' : item.endTime;
  if (endTime && endDate + endTime > item.date + time) return { date: item.date, time, endDate, endTime, allDay: false };
  const date = item.type === 'milestone' ? lastItemDate(item) : item.date;
  const end = new Date(Date.parse(`${date}T${time}:00Z`) + 3_600_000).toISOString();
  return { date, time, endDate: end.slice(0, 10), endTime: end.slice(11, 16), allDay: false };
}
/** Switches an item's type. `beforeBooking` is the draft that became a PC booking; its schedule returns unless the slot was edited. */
export function changeItemType(item: Item, type: Item['type'], beforeBooking: Item | null): Item {
  if (type === 'lab_pc') return { ...item, type, ...pcBookingSlot(item) };
  let from = item;
  if (item.type === 'lab_pc' && beforeBooking) {
    const slot = pcBookingSlot(beforeBooking);
    if ((Object.keys(slot) as (keyof typeof slot)[]).every((key) => item[key] === slot[key])) {
      const { type: oldType, date, time, endDate, endTime, allDay } = beforeBooking;
      from = { ...item, type: oldType, date, time, endDate, endTime, allDay };
    }
  }
  if (from.type === type) return from;
  if (type === 'milestone') return { ...from, type, time: from.endTime || from.time, endTime: '' };
  const endTime = from.type === 'milestone' ? '' : from.endTime;
  return { ...from, type, endTime: type === 'meeting' && !endTime ? from.time : endTime };
}
const formatter = new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Vienna',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
/** The Europe/Vienna date and time of an instant, in the form items store them. */
export function viennaDateTime(instant: Date) {
  const parts = formatter.formatToParts(instant);
  const p = (name:string) => parts.find(p=>p.type===name)!.value;
  return {date:`${p('year')}-${p('month')}-${p('day')}`,time:`${p('hour')}:${p('minute')}`};
}
/** Done items, and PC bookings whose end has passed. `now` is the current Europe/Vienna date and time. */
export function isFinished(item: Pick<Item,'type'|'status'|'date'|'endDate'|'endTime'>, now: { date: string; time: string }) {
  if (item.type !== 'lab_pc') return item.status === 'done';
  return (item.endDate || item.date) + item.endTime <= now.date + now.time;
}
