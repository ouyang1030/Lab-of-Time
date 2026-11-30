-- A lab has one shared PC. Half-open intervals allow back-to-back bookings.
CREATE TRIGGER lab_pc_booking_insert
BEFORE INSERT ON items WHEN NEW.type = 'lab_pc'
BEGIN
  SELECT RAISE(ABORT, 'lab_pc_time_conflict') FROM items
  WHERE group_id = NEW.group_id AND type = 'lab_pc'
    AND (date, time) < (COALESCE(NULLIF(NEW.end_date, ''), NEW.date), NEW.end_time)
    AND (COALESCE(NULLIF(end_date, ''), date), end_time) > (NEW.date, NEW.time);
END;
--> statement-breakpoint
CREATE TRIGGER lab_pc_booking_update
BEFORE UPDATE OF type, group_id, date, time, end_date, end_time ON items WHEN NEW.type = 'lab_pc'
BEGIN
  SELECT RAISE(ABORT, 'lab_pc_time_conflict') FROM items
  WHERE group_id = NEW.group_id AND type = 'lab_pc' AND id <> OLD.id
    AND (date, time) < (COALESCE(NULLIF(NEW.end_date, ''), NEW.date), NEW.end_time)
    AND (COALESCE(NULLIF(end_date, ''), date), end_time) > (NEW.date, NEW.time);
END;
