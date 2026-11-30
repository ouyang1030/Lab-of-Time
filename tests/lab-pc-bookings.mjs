import assert from 'node:assert/strict';

// Exercise the workspace API with two members of one lab and an independent lab.
export async function checkPcBookings(request, owner, member, outside) {
  const slot = {
    title: '', type: 'lab_pc', date: '2026-12-31', time: '23:00',
    endDate: '2027-01-01', endTime: '01:00', cycle: 'week', status: 'todo',
    priority: 'normal', description: '', location: '',
  };
  const reserve = (client, fields = {}, expected = 200) => request(client, {
    action: 'saveItem', item: { ...slot, ownerId: client.id, ...fields },
  }, expected);
  const cancel = (client, item, expected = 200) => request(client, {
    action: 'deleteItem', id: item.id, version: item.version,
  }, expected);
  const responses = await Promise.all([reserve(owner, {}, [200, 409]), reserve(member, {}, [200, 409])]);
  const success = responses.filter(result => !result.error);
  assert.equal(success.length, 1);
  const [booking] = success[0].items.filter(item => item.type === 'lab_pc');
  const name = success[0].members.find(person => person.id === booking.ownerId).name;
  const conflict = responses.find(result => result.error).error;
  for (const detail of [name, slot.date, slot.time, slot.endDate, slot.endTime]) assert.ok(conflict.includes(detail));
  assert.equal(booking.title, 'PC Booking');
  assert.equal((await request(member)).items.filter(item => item.type === 'lab_pc').length, 1);
  await reserve(outside);
  await reserve(member, { type: 'meeting', title: 'Meeting during PC booking' });
  const adjacent = { date: '2027-01-01', time: '01:00', endTime: '02:00' };
  const next = (await reserve(owner, adjacent)).items.find(item => item.type === 'lab_pc' && item.time === adjacent.time);
  await reserve(member, { ...next, ownerId: member.id }, 403);
  await cancel(member, next, 403);
  await reserve(owner, { ...next, time: '00:59' }, 409);
  assert.deepEqual((await request(owner)).items.find(item => item.id === next.id), next);
  await reserve(member, { endTime: '' }, 400);
  await reserve(member, { endDate: '', endTime: slot.time }, 400);
  await reserve(member, { allDay: true }, 400);
  await request(member, { action: 'saveItem', item: { ...slot, ownerId: member.id },
    repeat: { every: 'week', until: '2027-03-01' } }, 400);
  const moved = (await reserve(owner, { ...booking, time: '22:00', endDate: '', endTime: '23:00' }))
    .items.find(item => item.id === booking.id);
  assert.equal(moved.version, booking.version + 1);
  const replacement = (await reserve(member)).items.find(item => item.type === 'lab_pc' && item.time === slot.time);
  await cancel(member, replacement);
  await reserve(owner);
}
