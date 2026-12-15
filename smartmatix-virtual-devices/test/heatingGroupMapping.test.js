'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const WebSocket = require('ws');

const calendar = require('../src/calendar');
const calendarScheduler = require('../src/calendarScheduler');
const mappings = require('../src/mappings');
const fakeDevices = { getById: () => null, reload: () => {} };
const fakeDevicesStore = { update: () => {} };
const pluginPath = require.resolve('../src/plugin');
const originalLoad = Module._load;
let Plugin;
try {
  Module._load = function(request, parent, isMain) {
    if (parent?.filename === pluginPath && request === './devices') return fakeDevices;
    if (parent?.filename === pluginPath && request === './devicesStore') return fakeDevicesStore;
    return originalLoad.call(this, request, parent, isMain);
  };
  Plugin = require('../src/plugin');
} finally {
  Module._load = originalLoad;
}

const { HEATING_GROUP_TARGET } = mappings;

test('heating-group target is available for calendar and inbound thermostat mappings only', () => {
  const targets = mappings.getTargets('THERMOSTAT');
  assert.ok(targets.some((target) => target.id === HEATING_GROUP_TARGET));
  assert.equal(mappings.getTarget('LIGHT', HEATING_GROUP_TARGET), null);
  assert.ok(!mappings.getOutboundTargets('THERMOSTAT')
    .some((target) => target.id === HEATING_GROUP_TARGET));

  const { rules, errors } = mappings.validateRules([{
    externalName: 'temperature',
    externalValue: 'set',
    target: HEATING_GROUP_TARGET,
    targetValue: '21',
  }], 'THERMOSTAT');
  assert.deepEqual(errors, []);

  const evaluated = mappings.evaluate(rules, { temperature: 'set' }, 'THERMOSTAT');
  assert.deepEqual(evaluated.updates, [{
    featureType: 'heatingGroup',
    attribute: 'setPointTemperature',
    value: 21,
    target: HEATING_GROUP_TARGET,
  }]);

  const calendar = mappings.validateCalendar({
    enabled: true,
    url: 'https://calendar.test/feed.ics',
    target: HEATING_GROUP_TARGET,
    value: '21',
    fetchHour: 3,
  }, 'THERMOSTAT');
  assert.deepEqual(calendar.errors, []);
  assert.equal(calendar.config.target, HEATING_GROUP_TARGET);

  const outbound = mappings.validateOutboundCalls([{
    url: 'https://example.test/{value1}',
    rows: [{ source: HEATING_GROUP_TARGET, passThrough: true }],
  }], 'THERMOSTAT');
  assert.ok(outbound.errors.length > 0);
});

test('inbound group writes use the group target without adding an HCU device feature', async () => {
  const device = {
    deviceId: 'virtual-thermostat',
    deviceType: 'THERMOSTAT',
    features: [{ type: 'thermostat', setPointTemperature: 18 }],
  };
  const rule = {
    externalName: 'temperature',
    externalValue: 'set',
    passThrough: false,
    target: HEATING_GROUP_TARGET,
    targetValue: 21,
  };
  const originals = {
    getById: fakeDevices.getById,
    reload: fakeDevices.reload,
    update: fakeDevicesStore.update,
    getRules: mappings.getRules,
    setRules: mappings.setRules,
  };
  const writes = [];
  const storeUpdates = [];
  const ensuredFeatures = [];
  let statusEvents = 0;

  try {
    fakeDevices.getById = (deviceId) => deviceId === device.deviceId ? device : null;
    fakeDevices.reload = () => {};
    fakeDevicesStore.update = (...args) => storeUpdates.push(args);
    mappings.getRules = () => [rule];
    mappings.setRules = () => true;

    const plugin = Object.create(Plugin.prototype);
    plugin._lang = 'en';
    plugin._readAttribute = () => 18;
    plugin._writeAttribute = async (...args) => writes.push(args);
    plugin._sendStatusEvent = () => { statusEvents++; };
    plugin._ensureFeatures = (_deviceId, featureTypes) => ensuredFeatures.push([...featureTypes]);

    const result = await plugin._applyIncomingData(device.deviceId, { temperature: 'set' });
    assert.equal(result.applied.length, 1);
    assert.deepEqual(writes, [[device.deviceId, HEATING_GROUP_TARGET, 21]]);
    assert.deepEqual(storeUpdates, []);
    assert.equal(statusEvents, 0);

    const saved = plugin._saveMappingRules(device.deviceId, [rule]);
    assert.equal(saved.ok, true);
    assert.deepEqual(ensuredFeatures, [[]]);
  } finally {
    fakeDevices.getById = originals.getById;
    fakeDevices.reload = originals.reload;
    fakeDevicesStore.update = originals.update;
    mappings.getRules = originals.getRules;
    mappings.setRules = originals.setRules;
  }
});

test('setting a group temperature uses the ConnectAPI setpoint command', async () => {
  const group = {
    id: 'heating-group',
    setPointTemperature: 18,
    controlMode: 'AUTOMATIC',
  };
  const plugin = Object.create(Plugin.prototype);
  plugin.pluginId = 'test.plugin';
  plugin._ws = { readyState: WebSocket.OPEN };
  plugin._pendingHmipRequests = new Map();
  plugin._hmipSystemState = { groups: { [group.id]: group } };
  const requests = [];
  plugin._send = (request) => requests.push(request);

  const response = plugin._setHeatingGroupTemperatureForGroup(group.id, 21);
  assert.equal(requests[0].body.path, '/hmip/group/heating/setSetPointTemperature');
  assert.deepEqual(requests[0].body.body, {
    setPointTemperature: 21,
    groupId: group.id,
  });

  plugin._handleSystemResponse({ id: requests[0].id, body: { code: 200 } });
  await response;
  assert.equal(group.setPointTemperature, 21);
  assert.equal(group.controlMode, 'MANUAL');
});

test('calendar Party Mode resolves the owned thermostat by plugin device ID, not its name or cached HCU ID', async (t) => {
  const group = { id: 'heating-group', type: 'HEATING', metaGroupId: 'room', setPointTemperature: 18 };
  const remote = {
    id: 'new-hcu-id', type: 'PLUGIN_EXTERNAL', pluginId: 'test.plugin',
    pluginDeviceType: 'THERMOSTAT', pluginDeviceId: 'virtual-thermostat', label: 'Renamed in HCU',
    functionalChannels: { '0': { groups: ['room'] } },
  };
  const foreign = {
    ...remote, id: 'old-hcu-id', pluginId: 'another.plugin', label: 'Local name',
    functionalChannels: { '0': { groups: ['other-room'] } },
  };
  t.mock.method(fakeDevices, 'getById', () => ({
    deviceId: remote.pluginDeviceId, friendlyName: foreign.label, hcuDeviceId: foreign.id,
  }));
  const plugin = Object.create(Plugin.prototype);
  plugin.pluginId = 'test.plugin';
  plugin._ws = { readyState: WebSocket.OPEN };
  plugin._pendingHmipRequests = new Map();
  plugin._hmipSystemState = {
    devices: { [foreign.id]: foreign, [remote.id]: remote },
    groups: {
      room: { id: 'room', type: 'META' }, [group.id]: group,
      'other-room': { id: 'other-room', type: 'META' },
      other: { id: 'other', type: 'HEATING', metaGroupId: 'other-room' },
    },
  };
  const requests = [];
  plugin._send = (request) => requests.push(request);
  const previousTimezone = process.env.TZ;

  try {
    process.env.TZ = 'Europe/Berlin';
    const response = plugin._scheduleCalendarValue(
      remote.pluginDeviceId, HEATING_GROUP_TARGET,
      21,
      new Date('2026-12-12T20:45:00.000Z'));

    assert.equal(requests[0].body.path, '/hmip/group/heating/activatePartyMode');
    assert.deepEqual(requests[0].body.body, {
      temperature: 21,
      endTime: '2026_12_12 21:45',
      groupId: group.id,
    });

    plugin._handleSystemResponse({ id: requests[0].id, body: { code: 200 } });
    assert.deepEqual(await response, { managedByHcu: true });
    assert.equal(group.setPointTemperature, 21);
    assert.equal(await plugin._scheduleCalendarValue(remote.pluginDeviceId,
      'setPointTemperature.setPointTemperature', 21, new Date()), null);
    assert.equal(requests.length, 1);
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});

test('Party Mode refuses an unavailable snapshot, ambiguous thermostat, or removed thermostat', async () => {
  const plugin = Object.create(Plugin.prototype);
  plugin.pluginId = 'test.plugin';
  plugin._send = () => assert.fail('Unexpected HCU request');
  const activate = () => plugin._scheduleCalendarValue('local', HEATING_GROUP_TARGET, 21, new Date());
  await assert.rejects(activate, /Systemzustand/);

  const remote = {
    id: 'one', pluginId: plugin.pluginId, pluginDeviceId: 'local', type: 'PLUGIN_EXTERNAL',
    pluginDeviceType: 'THERMOSTAT', functionalChannels: { '1': { groups: ['heating'] } },
  };
  plugin._hmipSystemState = {
    devices: { one: remote, two: { ...remote, id: 'two' } },
    groups: { heating: { id: 'heating', type: 'HEATING' } },
  };
  await assert.rejects(activate, /mehrere/i);
  const remove = (id) => plugin._handleSystemEvent({
    body: { eventTransaction: { events: { '0': { pushEventType: 'DEVICE_REMOVED', id } } } },
  });
  remove('one');
  assert.equal(plugin._heatingGroupForDevice('local').id, 'heating');
  remove('two');
  await assert.rejects(activate, /nicht.*gefunden/);
});

test('calendar preheats at the start including lead time, adjusts the end after a calendar refresh, and never restores locally', async () => {
  const start = new Date('2026-12-12T20:00:00.000Z');
  const preheat = new Date('2026-12-12T19:45:00.000Z');
  let eventEnd = new Date('2026-12-12T20:30:25.000Z');
  const requestedEnd = new Date('2026-12-12T20:41:00.000Z');
  const laterEnd = new Date('2026-12-12T21:10:00.000Z');
  const device = { deviceId: 'virtual-thermostat' };
  const config = {
    enabled: true,
    url: 'https://calendar.test/feed.ics',
    keyword: '',
    target: HEATING_GROUP_TARGET,
    value: 21,
    fetchEveryHours: 1,
    leadEnabled: true,
    leadMinutes: 15,
    trailEnabled: true,
    trailMinutes: 10,
  };
  const calls = [];
  const writes = [];
  let state = { version: 1, devices: {} };
  const originalLoadEvents = calendar.loadEvents;
  calendar.loadEvents = async () => ({
    ok: true,
    events: [{ uid: 'event-1', summary: 'Test', start, end: eventEnd }],
  });

  const scheduler = calendarScheduler.create({
    getDevices: () => [device],
    getConfig: () => config,
    readValue: () => 18,
    writeValue: async (...args) => writes.push(args),
    scheduleValue: async (...args) => {
      calls.push(args);
      return { managedByHcu: true };
    },
    loadState: () => state,
    saveState: (newState) => { state = newState; },
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    await scheduler.tick(new Date(preheat.getTime() - 60_000));
    assert.equal(calls.length, 0);
    await scheduler.tick(preheat);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][3].getTime(), requestedEnd.getTime());
    assert.equal(state.devices[device.deviceId].managedByHcu, true);

    await scheduler.tick(start);
    assert.equal(calls.length, 1);

    eventEnd = new Date('2026-12-12T21:00:00.000Z');
    await scheduler.tick(new Date(start.getTime() + 60_000));
    assert.equal(calls.length, 1);
    await scheduler.refreshDevice(device.deviceId, new Date(start.getTime() + 60_000));
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].slice(1, 3), [HEATING_GROUP_TARGET, 21]);
    assert.equal(calls[1][3].getTime(), laterEnd.getTime());
    assert.equal(state.devices[device.deviceId].endsAt, laterEnd.getTime());
    await scheduler.tick(new Date(start.getTime() + 120_000));
    assert.equal(calls.length, 2);

    eventEnd = new Date('2026-12-12T20:45:00.000Z');
    await scheduler.refreshDevice(device.deviceId, new Date('2026-12-12T20:50:00.000Z'));
    assert.equal(calls.length, 3);
    assert.equal(calls[2][3].toISOString(), '2026-12-12T20:55:00.000Z');
    assert.equal(state.devices[device.deviceId].endsAt, calls[2][3].getTime());
    await scheduler.tick(new Date('2026-12-12T20:51:00.000Z'));
    assert.equal(calls.length, 3);

    await scheduler.tick(laterEnd);
    assert.deepEqual(writes, []);
    assert.deepEqual(state.devices, {});
  } finally {
    calendar.loadEvents = originalLoadEvents;
  }
});

test('calendar prolongs a running Party Mode once when an overlapping lead window starts', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);
  const config = {
    enabled: true,
    url: 'https://calendar.test/feed.ics',
    keyword: '',
    target: HEATING_GROUP_TARGET,
    value: 21,
    fetchEveryHours: 1,
    leadEnabled: true,
    leadMinutes: 30,
  };
  const events = [
    { uid: 'd', summary: 'D', start: at('10:15'), end: at('10:45') },
    { uid: 'a', summary: 'A', start: at('10:00'), end: at('11:00') },
    { uid: 'b', summary: 'B', start: at('11:00'), end: at('12:00') },
    { uid: 'c', summary: 'C', start: at('12:45'), end: at('13:00') },
    { uid: 'e', summary: 'E', start: at('14:00'), end: at('15:00') },
  ];
  const deadlines = [];
  const writes = [];
  const errors = [];
  let state = { version: 1, devices: {} };
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));

  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId: 'virtual-thermostat' }],
    getConfig: () => config,
    readValue: () => 18,
    writeValue: async (...args) => writes.push(args),
    scheduleValue: async (_deviceId, _target, _value, endTime) => {
      deadlines.push(endTime.toISOString().slice(11, 16));
      return { managedByHcu: true };
    },
    loadState: () => state,
    saveState: (newState) => { state = newState; },
    logger: { info() {}, warn() {}, error: (...args) => errors.push(args) },
  });

  // Windows: A 09:30-11:00, D 09:45-10:45 (inside A), B 10:30-12:00, C 12:15-13:00, E 13:30-15:00
  for (const [time, expected] of [
    ['09:30', ['11:00']],
    ['09:45', ['11:00']],
    ['10:29', ['11:00']],
    ['10:30', ['11:00', '12:00']],
    ['11:00', ['11:00', '12:00']],
    ['11:58', ['11:00', '12:00']],
  ]) {
    await scheduler.tick(at(time));
    assert.deepEqual(deadlines, expected, time);
  }
  assert.equal(state.devices['virtual-thermostat'].summary, 'B');

  // Party Mode has ended; the next meeting starts a new one
  await scheduler.tick(at('12:00'));
  assert.deepEqual(state.devices, {});
  await scheduler.tick(at('12:15'));
  await scheduler.tick(at('13:30'));
  assert.deepEqual(deadlines, ['11:00', '12:00', '13:00', '15:00']);
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});

test('calendar keeps a running Party Mode when a window with an earlier end starts, and shortens it only after a calendar change', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);
  const config = {
    enabled: true,
    url: 'https://calendar.test/feed.ics',
    keyword: '',
    target: HEATING_GROUP_TARGET,
    value: 21,
    fetchEveryHours: 1,
    leadEnabled: true,
    leadMinutes: 30,
  };
  const events = [
    { uid: 'a', summary: 'A', start: at('10:00'), end: at('12:00') },
    { uid: 'b', summary: 'B', start: at('10:30'), end: at('11:00') },
  ];
  const deadlines = [];
  let state = { version: 1, devices: {} };
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));

  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId: 'virtual-thermostat' }],
    getConfig: () => config,
    readValue: () => 18,
    writeValue: async () => assert.fail('Party Mode must not write locally'),
    scheduleValue: async (_deviceId, _target, _value, endTime) => {
      deadlines.push(endTime.toISOString().slice(11, 16));
      return { managedByHcu: true };
    },
    loadState: () => state,
    saveState: (newState) => { state = newState; },
    logger: { info() {}, warn() {}, error: (...args) => assert.fail(args.join(' ')) },
  });

  await scheduler.tick(at('09:30'));
  assert.deepEqual(deadlines, ['12:00']);

  // B's window starts while A is still running: nothing to change
  await scheduler.tick(at('10:00'));
  assert.deepEqual(deadlines, ['12:00']);
  assert.equal(state.devices['virtual-thermostat'].summary, 'A');

  // A disappears from the calendar; B (ending earlier) is now the only meeting
  events.shift();
  await scheduler.refreshDevice('virtual-thermostat', at('10:01'));
  assert.deepEqual(deadlines, ['12:00', '11:00']);
  assert.equal(state.devices['virtual-thermostat'].summary, 'B');
  assert.equal(new Date(state.devices['virtual-thermostat'].endsAt).toISOString().slice(11, 16), '11:00');
});

test('calendar refresh starts newly discovered meetings throughout the effective window', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);
  for (const [phase, time, leadEnabled, refreshAll] of [
    ['lead time', '09:45', true, false],
    ['meeting without lead time', '10:30', false, true],
    ['trail time', '11:05', true, false],
  ]) {
    await t.test(phase, async (t) => {
      const deviceId = 'virtual-thermostat';
      const config = {
        enabled: true, url: 'https://calendar.test/feed.ics',
        target: HEATING_GROUP_TARGET, value: 21, fetchEveryHours: 1,
        leadEnabled, leadMinutes: 30, trailEnabled: true, trailMinutes: 10,
      };
      let events = [];
      let state = { version: 1, devices: {} };
      const calls = [];
      t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));
      const scheduler = calendarScheduler.create({
        getDevices: () => [{ deviceId }],
        getConfig: () => config,
        readValue: () => assert.fail('Party Mode must not read a local setpoint'),
        writeValue: async () => assert.fail('Party Mode must not write locally'),
        scheduleValue: async (...args) => {
          calls.push(args);
          return { managedByHcu: true };
        },
        loadState: () => structuredClone(state),
        saveState: (newState) => { state = newState; },
        logger: { info() {}, warn() {}, error: (...args) => assert.fail(args.join(' ')) },
      });

      await scheduler.tick(at('09:00'));
      events = [{ uid: 'meeting', summary: 'Meeting', start: at('10:00'), end: at('11:00') }];
      await scheduler.refreshDevice(deviceId, at('09:15'));
      assert.equal(calls.length, 0, 'Do not start before the effective window');

      if (refreshAll) await scheduler.refreshAll(at(time));
      else await scheduler.refreshDevice(deviceId, at(time));
      assert.equal(calls.length, 1, 'Start directly at refresh, without a tick');
      assert.equal(calls[0][3].getTime(), at('11:10').getTime());
      assert.equal(state.devices[deviceId].endsAt, at('11:10').getTime());

      await scheduler.refreshDevice(deviceId, at(time));
      await scheduler.tick(at(time));
      assert.equal(calls.length, 1, 'No duplicate activation after refresh');

      // The persisted Party Mode has expired; a refresh discovers another current meeting.
      events = [{ uid: 'next', summary: 'Next', start: at('12:00'), end: at('13:00') }];
      await scheduler.refreshAll(at('12:15'));
      assert.equal(calls.length, 2);
      assert.equal(state.devices[deviceId].summary, 'Next');
      assert.equal(state.devices[deviceId].endsAt, at('13:10').getTime());
    });
  }
});

test('calendar refresh lets a deleted or moved meeting expire soon without polling', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}.000Z`);
  for (const [change, replacement] of [
    ['deleted', []],
    ['moved later', [{ uid: 'meeting', summary: 'Meeting', start: at('13:00:00'), end: at('14:00:00') }]],
    ['moved earlier', [{ uid: 'meeting', summary: 'Meeting', start: at('08:00:00'), end: at('09:00:00') }]],
  ]) {
    await t.test(change, async (t) => {
      const deviceId = 'virtual-thermostat';
      const config = {
        enabled: true, url: 'https://calendar.test/feed.ics',
        target: HEATING_GROUP_TARGET, value: 21, fetchEveryHours: 1,
        leadEnabled: true, leadMinutes: 30,
      };
      let events = [{ uid: 'meeting', summary: 'Meeting', start: at('10:00:00'), end: at('12:00:00') }];
      let state = { version: 1, devices: {} };
      const calls = [];
      t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));
      const scheduler = calendarScheduler.create({
        getDevices: () => [{ deviceId }],
        getConfig: () => config,
        readValue: () => 18,
        writeValue: async () => assert.fail('Party Mode must not write locally'),
        scheduleValue: async (...args) => {
          calls.push(args);
          return { managedByHcu: true };
        },
        loadState: () => structuredClone(state),
        saveState: (newState) => { state = newState; },
        logger: { info() {}, warn() {}, error: (...args) => assert.fail(args.join(' ')) },
      });

      await scheduler.tick(at('09:45:00'));
      events = replacement;
      config.value = 22;
      const refreshedAt = at('09:46:05');
      await scheduler.refreshDevice(deviceId, refreshedAt);
      assert.equal(calls.length, 2, 'Shorten directly at refresh');
      assert.equal(calls[1][2], 21, 'Keep the running temperature until expiry');
      const endTime = calls[1][3].getTime();
      assert.ok(endTime - refreshedAt.getTime() >= 60_000);
      assert.ok(endTime - refreshedAt.getTime() < 120_000);
      assert.equal(endTime, at('09:48:00').getTime());
      assert.equal(state.devices[deviceId].endsAt, endTime);

      await scheduler.refreshAll(at('09:46:10'));
      await scheduler.tick(at('09:47:00'));
      assert.equal(calls.length, 2, 'Do not extend or resend the pending expiry');
      assert.equal(state.devices[deviceId].endsAt, endTime);
      await scheduler.tick(at('09:48:00'));
      assert.equal(calls.length, 2);
      assert.deepEqual(state.devices, {});

      if (change === 'moved later') {
        await scheduler.refreshDevice(deviceId, at('12:45:00'));
        assert.equal(calls.length, 3, 'Reactivate in the shifted meeting lead window');
        assert.equal(calls[2][3].getTime(), at('14:00:00').getTime());
      }
    });
  }
});

test('calendar refresh failures preserve confirmed state and do not retry HCU commands on ticks', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);
  const deviceId = 'virtual-thermostat';
  const config = {
    enabled: true, url: 'https://calendar.test/feed.ics',
    target: HEATING_GROUP_TARGET, value: 21, fetchEveryHours: 1,
    leadEnabled: true, leadMinutes: 30,
  };
  let result = {
    ok: true, events: [{ uid: 'meeting', summary: 'Meeting', start: at('10:00'), end: at('12:00') }],
  };
  let rejectSchedule = false;
  let state = { version: 1, devices: {} };
  const calls = [];
  const errors = [];
  t.mock.method(calendar, 'loadEvents', async () => result);
  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId }],
    getConfig: () => config,
    readValue: () => 18,
    writeValue: async () => assert.fail('Party Mode must not write locally'),
    scheduleValue: async (...args) => {
      calls.push(args);
      if (rejectSchedule) throw new Error('HCU rejected the change');
      return { managedByHcu: true };
    },
    loadState: () => structuredClone(state),
    saveState: (newState) => { state = newState; },
    logger: { info() {}, warn() {}, error: (...args) => errors.push(args.join(' ')) },
  });

  await scheduler.tick(at('09:45'));
  result = { ok: false, error: 'Calendar unavailable' };
  await scheduler.refreshDevice(deviceId, at('09:46'));
  await scheduler.tick(at('09:47'));
  assert.equal(calls.length, 1);
  assert.equal(state.devices[deviceId].endsAt, at('12:00').getTime());

  result = { ok: true, events: [] };
  rejectSchedule = true;
  await scheduler.refreshDevice(deviceId, at('09:48'));
  assert.equal(calls.length, 2);
  assert.equal(state.devices[deviceId].endsAt, at('12:00').getTime());
  assert.equal(errors.length, 1);
  assert.match(errors[0], /HCU rejected the change/);
  await scheduler.tick(at('09:49'));
  assert.equal(calls.length, 2, 'Retry only on another refresh, not on a tick');
  assert.equal(state.devices[deviceId].endsAt, at('12:00').getTime());

  rejectSchedule = false;
  await scheduler.refreshAll(at('09:50'));
  assert.equal(calls.length, 3);
  assert.equal(state.devices[deviceId].endsAt, at('09:51').getTime());

  await scheduler.tick(at('09:51'));
  result = {
    ok: true, events: [{ uid: 'meeting', summary: 'Meeting', start: at('10:00'), end: at('12:00') }],
  };
  rejectSchedule = true;
  await scheduler.refreshDevice(deviceId, at('09:52'));
  assert.equal(calls.length, 4);
  assert.deepEqual(state.devices, {});
  await scheduler.tick(at('09:53'));
  assert.equal(calls.length, 4, 'Do not retry a rejected refresh activation on ticks');

  rejectSchedule = false;
  await scheduler.refreshAll(at('09:54'));
  assert.equal(calls.length, 5);
  assert.equal(state.devices[deviceId].endsAt, at('12:00').getTime());
});

test('calendar refresh leaves ordinary set-and-restore targets to the scheduler tick', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);
  const deviceId = 'virtual-thermostat';
  const config = {
    enabled: true, url: 'https://calendar.test/feed.ics', fetchEveryHours: 1,
    target: 'setPointTemperature.setPointTemperature', value: 21,
  };
  let events = [{ uid: 'meeting', summary: 'Meeting', start: at('10:00'), end: at('11:00') }];
  let state = { version: 1, devices: {} };
  let value = 18;
  const writes = [];
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));
  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId }],
    getConfig: () => config,
    readValue: () => value,
    writeValue: async (_deviceId, _target, next) => { value = next; writes.push(next); },
    scheduleValue: async () => null,
    loadState: () => structuredClone(state),
    saveState: (newState) => { state = newState; },
    logger: { info() {}, warn() {}, error: (...args) => assert.fail(args.join(' ')) },
  });

  await scheduler.refreshDevice(deviceId, at('10:15'));
  assert.deepEqual(writes, []);
  await scheduler.tick(at('10:15'));
  assert.deepEqual(writes, [21]);
  events = [];
  await scheduler.refreshDevice(deviceId, at('10:16'));
  assert.deepEqual(writes, [21]);
  await scheduler.tick(at('10:16'));
  assert.deepEqual(writes, [21, 18]);
});

test('calendar refresh and a concurrent tick do not activate the same meeting twice', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);
  const deviceId = 'virtual-thermostat';
  const config = {
    enabled: true, url: 'https://calendar.test/feed.ics',
    target: HEATING_GROUP_TARGET, value: 21, fetchEveryHours: 1,
    leadEnabled: true, leadMinutes: 30,
  };
  let events = [];
  let state = { version: 1, devices: {} };
  let calls = 0;
  let requestStarted;
  let confirmRequest;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  const confirmed = new Promise((resolve) => { confirmRequest = resolve; });
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));
  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId }],
    getConfig: () => config,
    readValue: () => 18,
    writeValue: async () => assert.fail('Party Mode must not write locally'),
    scheduleValue: async () => {
      calls++;
      if (calls === 1) {
        requestStarted();
        await confirmed;
      }
      return { managedByHcu: true };
    },
    loadState: () => structuredClone(state),
    saveState: (newState) => { state = newState; },
    logger: { info() {}, warn() {}, error: (...args) => assert.fail(args.join(' ')) },
  });

  await scheduler.tick(at('09:00'));
  events = [{ uid: 'meeting', summary: 'Meeting', start: at('10:00'), end: at('11:00') }];
  const refresh = scheduler.refreshDevice(deviceId, at('09:45'));
  await started;
  const tick = scheduler.tick(at('09:45'));
  confirmRequest();
  await Promise.all([refresh, tick]);
  assert.equal(calls, 1);
  assert.equal(state.devices[deviceId].endsAt, at('11:00').getTime());
});
