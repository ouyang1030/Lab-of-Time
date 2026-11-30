import test from "node:test";
import assert from "node:assert/strict";
import {
  dateKey,
  parseDate,
  startOfWeek,
  monthDays,
  periodRange,
  navigateDate,
  validDate,
  addDays,
  layoutWeekRow,
} from "../lib/calendar.ts";
import { canEdit } from "../lib/model.ts";
import { toCalendar } from "../lib/ics.ts";
import { changeItemType, isFinished, pcBookingSlot, viennaDateTime } from "../lib/item-dates.ts";

test("Monday weeks span year boundaries without dropping dates", () => {
  assert.equal(dateKey(startOfWeek(parseDate("2027-01-03"))), "2026-12-28");
  assert.deepEqual(periodRange(parseDate("2027-01-03"), "week"), [
    "2026-12-28",
    "2027-01-03",
  ]);
});
test("Month grid covers leap days and complete Monday–Sunday weeks", () => {
  const days = monthDays(parseDate("2024-02-29"));
  assert.equal(days[0].getDay(), 1);
  assert.equal(days.at(-1).getDay(), 0);
  assert.equal(days.length % 7, 0);
  assert.equal(days.filter((day) => day.getMonth() === 1).length, 29);
});
test("Month navigation from 31st never skips a month; quarters cross years", () => {
  assert.equal(
    dateKey(navigateDate(parseDate("2026-01-31"), "month", 1)),
    "2026-02-01",
  );
  assert.equal(
    dateKey(navigateDate(parseDate("2026-11-09"), "quarter", 1)),
    "2027-02-01",
  );
  assert.deepEqual(periodRange(parseDate("2027-02-01"), "quarter"), [
    "2027-01-01",
    "2027-03-31",
  ]);
  assert.deepEqual(periodRange(parseDate("2026-11-10"), "year"), [
    "2026-01-01",
    "2026-12-31",
  ]);
  assert.equal(
    dateKey(navigateDate(parseDate("2026-11-10"), "year", 1)),
    "2027-01-01",
  );
});
test("External date validation rejects normalized invalid dates", () => {
  assert.equal(validDate("2026-02-29"), false);
  assert.equal(validDate("2024-02-29"), true);
  assert.equal(validDate("2026-13-01"), false);
  assert.equal(validDate("2026-11-31"), false);
});
test("Members edit their own work, administrators edit group work, suspended users edit nothing", () => {
  const item = { ownerId: "alice" };
  assert.equal(
    canEdit({ id: "alice", role: "member", active: true }, item),
    true,
  );
  assert.equal(
    canEdit({ id: "bob", role: "member", active: true }, item),
    false,
  );
  assert.equal(canEdit({ id: "bob", role: "admin", active: true }, item), true);
  assert.equal(
    canEdit({ id: "bob", role: "owner", active: false }, item),
    false,
  );
});
test("ICS preserves timezone, escapes text, and folds Unicode at octet boundaries", () => {
  const calendar = toCalendar([
    {
      id: "one",
      title: "科研讨论，方法;结果",
      description: "第一行\n第二行" + "研究".repeat(60),
      location: "302",
      date: "2026-11-09",
      time: "14:00",
      endTime: "15:00",
      type: "meeting",
      version: 1,
    },
  ]);
  assert.match(calendar, /DTSTART;TZID=Europe\/Vienna:20261109T140000/);
  assert.match(calendar, /DTEND;TZID=Europe\/Vienna:20261109T150000/);
  assert.match(calendar, /方法\\;结果/);
  assert.match(calendar, /第一行\\n第二行/);
  for (const line of calendar.split("\r\n"))
    assert.ok(Buffer.byteLength(line) <= 75);
});

test("cross-day item tags connect across consecutive days in consistent tracks", () => {
  // Week from Mon 2026-11-09 to Sun 2026-11-15
  const monday = parseDate("2026-11-09");
  const week = Array.from({ length: 7 }, (_, i) => addDays(monday, i));

  const multiDayItem = {
    id: "conf",
    title: "Conference",
    date: "2026-11-10", // Tue (col 1)
    endDate: "2026-11-13", // Fri (col 4, exclusive for all-day -> through 2026-11-12 Thu, or inclusive timed)
    allDay: false,
    time: "09:00",
    endTime: "17:00",
    type: "meeting",
    status: "todo",
    priority: "normal",
    ownerId: "owner",
    description: "",
    location: "Hall A",
    cycle: "week",
    version: 1,
  };

  const singleDayMon = {
    id: "prep",
    title: "Prep",
    date: "2026-11-09", // Mon (col 0)
    time: "10:00",
    endTime: "11:00",
    type: "task",
    status: "todo",
    priority: "normal",
    ownerId: "owner",
    description: "",
    location: "",
    cycle: "week",
    version: 1,
  };

  const slots = layoutWeekRow(week, [singleDayMon, multiDayItem], false);

  // Mon (col 0): Prep is at slot 0
  assert.equal(slots[0][0]?.item.id, "prep");
  assert.equal(slots[0][0]?.isMultiDay, false);
  assert.equal(slots[0][0]?.connectLeft, false);
  assert.equal(slots[0][0]?.connectRight, false);

  // Tue (col 1): Conference starts -> slot 0 (lowest free across Tue..Fri)
  const tue = slots[1][0];
  assert.ok(tue);
  assert.equal(tue.item.id, "conf");
  assert.equal(tue.isMultiDay, true);
  assert.equal(tue.connectLeft, false); // start of event
  assert.equal(tue.connectRight, true); // connects to Wed

  // Wed (col 2): Conference middle -> slot 0
  const wed = slots[2][0];
  assert.ok(wed);
  assert.equal(wed.item.id, "conf");
  assert.equal(wed.connectLeft, true); // connects from Tue
  assert.equal(wed.connectRight, true); // connects to Thu

  // Thu (col 3): Conference middle -> slot 0
  const thu = slots[3][0];
  assert.ok(thu);
  assert.equal(thu.item.id, "conf");
  assert.equal(thu.connectLeft, true);
  assert.equal(thu.connectRight, true);

  // Fri (col 4): Conference ends -> slot 0
  const fri = slots[4][0];
  assert.ok(fri);
  assert.equal(fri.item.id, "conf");
  assert.equal(fri.connectLeft, true);
  assert.equal(fri.connectRight, false); // end of event

  // Sat (col 5): No events
  assert.equal(slots[5].length, 0);
});

test("parallel multi-day events preserve vertical slot alignment with spacers", () => {
  const monday = parseDate("2026-11-09");
  const week = Array.from({ length: 7 }, (_, i) => addDays(monday, i));

  // Event A: Mon-Wed (col 0..2)
  const itemA = {
    id: "a",
    title: "Event A",
    date: "2026-11-09",
    endDate: "2026-11-11",
    time: "09:00",
    endTime: "10:00",
    type: "task",
    status: "todo",
    priority: "normal",
    ownerId: "owner",
    description: "",
    location: "",
    cycle: "week",
    version: 1,
  };

  // Event B: Tue-Thu (col 1..3) -> overlaps with A on Tue and Wed, so must take slot 1
  const itemB = {
    id: "b",
    title: "Event B",
    date: "2026-11-10",
    endDate: "2026-11-12",
    time: "10:00",
    endTime: "11:00",
    type: "meeting",
    status: "todo",
    priority: "normal",
    ownerId: "owner",
    description: "",
    location: "",
    cycle: "week",
    version: 1,
  };

  const slots = layoutWeekRow(week, [itemA, itemB], false);

  // Tue (col 1): slot 0 is Event A, slot 1 is Event B
  assert.equal(slots[1][0]?.item.id, "a");
  assert.equal(slots[1][1]?.item.id, "b");

  // Wed (col 2): slot 0 is Event A, slot 1 is Event B
  assert.equal(slots[2][0]?.item.id, "a");
  assert.equal(slots[2][1]?.item.id, "b");

  // Thu (col 3): Event A has ended. Slot 1 is Event B.
  // Slot 0 has a spacer (null) so Event B remains in slot 1 and stays aligned!
  assert.equal(slots[3][0], null);
  assert.equal(slots[3][1]?.item.id, "b");
  assert.equal(slots[3][1]?.connectLeft, true);
  assert.equal(slots[3][1]?.connectRight, false);
});

test("ICS export keeps every text value on its own content line", () => {
  const item = {
    id: "i1", title: "Review\rBEGIN:VALARM", type: "task", ownerId: "m1",
    date: "2026-11-10", time: "09:00", endTime: "10:00", cycle: "week",
    status: "todo", priority: "normal", description: "a\r\nb\nc", location: "", url: "", version: 1,
  };
  const lines = toCalendar([item]).split("\r\n");
  assert.ok(lines.includes("SUMMARY:Review\\nBEGIN:VALARM"));
  assert.ok(lines.includes("DESCRIPTION:a\\nb\\nc"));
  assert.ok(!lines.some((line) => line.startsWith("BEGIN:VALARM")));
});

const scheduled = (fields) => ({
  type: "task", date: "2026-12-01", time: "09:00", endDate: "", endTime: "", allDay: false, ...fields,
});
test("A PC booking ignores end times the form never shows", () => {
  const hour = (date, time, endDate, endTime) => ({ date, time, endDate, endTime, allDay: false });
  const milestone = { type: "milestone", endDate: "2026-12-05", time: "17:00" };
  for (const endTime of ["10:00", ""])
    assert.deepEqual(pcBookingSlot(scheduled({ ...milestone, endTime })), hour("2026-12-05", "17:00", "2026-12-05", "18:00"));
  // All-day end dates are exclusive: this milestone is due on Dec 4.
  assert.deepEqual(pcBookingSlot(scheduled({ ...milestone, allDay: true, endTime: "10:00" })), hour("2026-12-04", "17:00", "2026-12-04", "18:00"));
  assert.deepEqual(pcBookingSlot(scheduled({ type: "meeting", allDay: true, endDate: "2026-12-05", endTime: "10:00" })), hour("2026-12-01", "09:00", "2026-12-01", "10:00"));
  assert.deepEqual(pcBookingSlot(scheduled({ type: "meeting", endDate: "2026-12-02", endTime: "01:00" })), hour("2026-12-01", "09:00", "2026-12-02", "01:00"));
  assert.deepEqual(pcBookingSlot(scheduled({ date: "2026-12-31", time: "23:30" })), hour("2026-12-31", "23:30", "2027-01-01", "00:30"));
});
test("Switching back from a PC booking restores the schedule unless its slot was edited", () => {
  const task = scheduled({ allDay: true, endDate: "2026-12-05" });
  const milestone = scheduled({ type: "milestone", endDate: "2026-12-05", time: "17:00", endTime: "10:00" });
  for (const before of [task, milestone]) {
    const booking = changeItemType(before, "lab_pc", null);
    assert.deepEqual(changeItemType(booking, before.type, before), before);
  }
  const renamed = { ...changeItemType(task, "lab_pc", null), title: "Render" };
  assert.deepEqual(changeItemType(renamed, "task", task), { ...task, title: "Render" });
  const asTask = changeItemType(changeItemType(milestone, "lab_pc", null), "task", milestone);
  assert.deepEqual(asTask, { ...milestone, type: "task", endTime: "" });
  const edited = { ...changeItemType(task, "lab_pc", null), time: "14:00", endTime: "16:00" };
  assert.deepEqual(changeItemType(edited, "meeting", task), { ...edited, type: "meeting" });
});
test("Booking cut-offs use Vienna time across midnight and daylight saving", () => {
  assert.deepEqual(viennaDateTime(new Date("2026-12-31T23:05:00Z")), { date: "2027-01-01", time: "00:05" });
  assert.deepEqual(viennaDateTime(new Date("2026-07-01T22:30:00Z")), { date: "2026-07-02", time: "00:30" });
});
test("PC bookings finish when their end passes; other items finish when done", () => {
  const booking = scheduled({ type: "lab_pc", status: "todo", date: "2026-12-31", time: "23:00", endDate: "2027-01-01", endTime: "01:00" });
  assert.equal(isFinished(booking, { date: "2026-12-31", time: "23:59" }), false);
  assert.equal(isFinished(booking, { date: "2027-01-01", time: "00:59" }), false);
  assert.equal(isFinished(booking, { date: "2027-01-01", time: "01:00" }), true);
  assert.equal(isFinished({ ...booking, endDate: "", endTime: "23:30" }, { date: "2026-12-31", time: "23:30" }), true);
  const later = { date: "2027-06-01", time: "12:00" };
  assert.equal(isFinished({ ...booking, type: "meeting" }, later), false);
  assert.equal(isFinished({ ...booking, type: "task", status: "done" }, { date: "2026-01-01", time: "00:00" }), true);
});

test("the longest item takes the top track, so it stays visible after shorter ones end", () => {
  const monday = parseDate("2026-12-07");
  const week = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const item = (id, endDate, time) => ({
    id, date: "2026-12-07", endDate, allDay: false, time, endTime: "17:00", type: "meeting",
  });
  const slots = layoutWeekRow(week, [
    item("a", "2026-12-08", "08:00"),
    item("b", "2026-12-08", "09:00"),
    item("c", "2026-12-08", "10:00"),
    item("long", "2026-12-11", "11:00"),
  ]);
  for (const day of slots.slice(0, 5)) assert.equal(day[0]?.item.id, "long");
  assert.deepEqual(slots[0].map((slot) => slot?.item.id), ["long", "a", "b", "c"]);
});
