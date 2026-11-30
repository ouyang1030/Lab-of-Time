// Pure three-way merge between an external calendar feed and imported meetings.
// The last synced external values ("base") are stored per item, so a field the
// member edited locally is kept while untouched fields follow the source.
import type { ImportedEvent, ImportRange } from "./import-calendar.ts";
import { overlapsDates } from "./item-dates.ts";
import type { Item } from "./model.ts";

export type SyncFields = Pick<ImportedEvent, "title" | "date" | "endDate" | "allDay" | "time" | "endTime" | "description" | "location">;
export type SourceData = { uid: string; key: string; fields: SyncFields };
/** What an import stores in the fields a feed does not supply; any other value is a local edit. */
export const IMPORT_DEFAULTS = {
  type: "meeting", cycle: "week", status: "todo", priority: "normal", url: "",
  seriesId: "", repeatEvery: "", repeatUntil: "",
} as const;
export const IMPORT_DEFAULT_KEYS = Object.keys(IMPORT_DEFAULTS) as (keyof typeof IMPORT_DEFAULTS)[];
export type ExistingImport = SyncFields & Pick<Item, keyof typeof IMPORT_DEFAULTS> & {
  id: string; ownerId: string; version: number; sourceData: string; importBatch: string; subscriptionId: string; hasRsvp: boolean;
};
export type IncomingImport = { id: string; event: ImportedEvent };
export type SyncPlan = {
  insert: IncomingImport[];
  update: { id: string; version: number; fields: Partial<SyncFields>; sourceData: string; subscriptionId: string }[];
  remove: { id: string; version: number }[];
  preserved: number;
};

// Schedule fields only make sense together; text fields merge independently.
const GROUPS: (keyof SyncFields)[][] = [["date", "endDate", "allDay", "time", "endTime"], ["title"], ["description"], ["location"]];

export async function importedItemId(groupId: string, memberId: string, sourceName: string, key: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([groupId, memberId, sourceName, key])));
  return "ics-" + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function syncFields(source: SyncFields): SyncFields {
  const { title, date, endDate, allDay, time, endTime, description, location } = source;
  return { title, date, endDate, allDay, time, endTime, description, location };
}

export function sourceDataFor(event: ImportedEvent): string {
  return JSON.stringify({ uid: event.uid, key: event.key, fields: syncFields(event) } satisfies SourceData);
}

function readSourceData(row: ExistingImport): SourceData | null {
  if (!row.sourceData) return null;
  return JSON.parse(row.sourceData) as SourceData;
}

const sameGroup = (a: SyncFields, b: SyncFields, group: (keyof SyncFields)[]) => group.every((key) => a[key] === b[key]);

function isUnedited(row: ExistingImport, importerId: string, source: SourceData) {
  return row.ownerId === importerId && !row.hasRsvp
    && sameGroup(syncFields(row), source.fields, Object.keys(source.fields) as (keyof SyncFields)[])
    && IMPORT_DEFAULT_KEYS.every((key) => row[key] === IMPORT_DEFAULTS[key]);
}

/** `existing` holds every import under this calendar name; only items this subscription tracks are removed. */
export function planSync({ existing, incoming, incomplete, importerId, subscriptionId, range }: {
  existing: ExistingImport[];
  incoming: IncomingImport[];
  incomplete: string[];
  importerId: string;
  subscriptionId: string;
  range: ImportRange;
}): SyncPlan {
  const plan: SyncPlan = { insert: [], update: [], remove: [], preserved: 0 };
  const rows = new Map(existing.map((row) => [row.id, row]));
  for (const entry of incoming) {
    const row = rows.get(entry.id);
    if (!row) { plan.insert.push(entry); continue; }
    if (row.ownerId !== importerId) { plan.preserved++; continue; }
    const external = syncFields(entry.event), local = syncFields(row);
    // Legacy imports without a stored base count as untouched only while unedited.
    const base = readSourceData(row)?.fields ?? (row.version === 1 ? local : null);
    const fields: Partial<SyncFields> = {};
    let conflict = false;
    for (const group of GROUPS) {
      if (sameGroup(external, local, group)) continue;
      if (base && sameGroup(local, base, group)) Object.assign(fields, Object.fromEntries(group.map((key) => [key, external[key]])));
      else if (!base || !sameGroup(external, base, group)) conflict = true;
    }
    if (conflict) plan.preserved++;
    const sourceData = sourceDataFor(entry.event);
    // Finding a meeting in the feed proves it belongs to it, which also covers meetings synced before
    // ownership was stored. Meetings imported from a file follow the feed but are never removed by it.
    const tracker = row.importBatch ? "" : subscriptionId;
    if (Object.keys(fields).length || sourceData !== row.sourceData || tracker !== row.subscriptionId)
      plan.update.push({ id: row.id, version: row.version, fields, sourceData, subscriptionId: tracker });
  }
  // An empty feed is more likely a provider glitch than a deliberate wipe.
  if (!incoming.length) return plan;
  const seen = new Set(incoming.map((entry) => entry.id)), failed = new Set(incomplete);
  for (const row of existing) {
    if (row.subscriptionId !== subscriptionId || seen.has(row.id) || !overlapsDates(row, range.from, range.to)) continue;
    const source = readSourceData(row);
    if (source && isUnedited(row, importerId, source) && !failed.has(source.uid)) plan.remove.push({ id: row.id, version: row.version });
    else plan.preserved++;
  }
  return plan;
}

