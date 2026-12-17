'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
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

test('calendar capture and restore address the owned thermostat by plugin device ID, not its name or cached HCU ID', async (t) => {
  const group = { id: 'heating-group', type: 'HEATING', metaGroupId: 'room', setPointTemperature: 18, controlMode: 'AUTOMATIC' };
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
  const writes = [];
  plugin._send = (request) => requests.push(request);
  plugin._writeAttribute = async (...args) => writes.push(args);

  assert.deepEqual(plugin._captureCalendarState(remote.pluginDeviceId, HEATING_GROUP_TARGET),
    { controlMode: 'AUTOMATIC' });
  assert.equal(plugin._captureCalendarState(remote.pluginDeviceId,
    'setPointTemperature.setPointTemperature'), undefined);

  // The room ran automatically before the meeting: return it to AUTOMATIC
  const restore = plugin._restoreCalendarValue(remote.pluginDeviceId,
    { target: HEATING_GROUP_TARGET, controlMode: 'AUTOMATIC', previous: 18, applied: 21 });
  assert.equal(requests[0].body.path, '/hmip/group/heating/setControlMode');
  assert.deepEqual(requests[0].body.body, {
    controlMode: 'AUTOMATIC',
    groupId: group.id,
  });
  plugin._handleSystemResponse({ id: requests[0].id, body: { code: 200 } });
  await restore;
  assert.deepEqual(writes, []);

  // The room ran manually before the meeting: write the previous setpoint back
  await plugin._restoreCalendarValue(remote.pluginDeviceId,
    { target: HEATING_GROUP_TARGET, controlMode: 'MANUAL', previous: 18, applied: 21 });
  assert.deepEqual(writes, [[remote.pluginDeviceId, HEATING_GROUP_TARGET, 18]]);
  assert.equal(requests.length, 1);
});

test('calendar restore ends a legacy HCU Party Mode via the automatic mode', async (t) => {
  const group = { id: 'heating-group', type: 'HEATING', metaGroupId: 'room', setPointTemperature: 21, controlMode: 'MANUAL' };
  const remote = {
    id: 'hcu-id', type: 'PLUGIN_EXTERNAL', pluginId: 'test.plugin',
    pluginDeviceType: 'THERMOSTAT', pluginDeviceId: 'virtual-thermostat',
    functionalChannels: { '0': { groups: ['room'] } },
  };
  t.mock.method(fakeDevices, 'getById', () => ({ deviceId: remote.pluginDeviceId }));
  const plugin = Object.create(Plugin.prototype);
  plugin.pluginId = 'test.plugin';
  plugin._ws = { readyState: WebSocket.OPEN };
  plugin._pendingHmipRequests = new Map();
  plugin._hmipSystemState = {
    devices: { [remote.id]: remote },
    groups: { room: { id: 'room', type: 'META' }, [group.id]: group },
  };
  const requests = [];
  plugin._send = (request) => requests.push(request);

  // Entries of older plugin versions have no previous setpoint; the HCU
  // Party Mode ends by returning the group to its profile.
  const restore = plugin._restoreCalendarValue('virtual-thermostat',
    { target: HEATING_GROUP_TARGET, managedByHcu: true, previous: null, applied: 21 });
  assert.equal(requests[0].body.path, '/hmip/group/heating/setControlMode');
  assert.deepEqual(requests[0].body.body, { controlMode: 'AUTOMATIC', groupId: group.id });
  plugin._handleSystemResponse({ id: requests[0].id, body: { code: 200 } });
  await restore;
  assert.equal(group.controlMode, 'AUTOMATIC');
});

test('calendar capture refuses an unavailable snapshot, ambiguous thermostat, or removed thermostat', async () => {
  const plugin = Object.create(Plugin.prototype);
  plugin.pluginId = 'test.plugin';
  plugin._send = () => assert.fail('Unexpected HCU request');
  const capture = () => plugin._captureCalendarState('local', HEATING_GROUP_TARGET);
  assert.throws(capture, /Systemzustand/);

  const remote = {
    id: 'one', pluginId: plugin.pluginId, pluginDeviceId: 'local', type: 'PLUGIN_EXTERNAL',
    pluginDeviceType: 'THERMOSTAT', functionalChannels: { '1': { groups: ['heating'] } },
  };
  plugin._hmipSystemState = {
    devices: { one: remote, two: { ...remote, id: 'two' } },
    groups: { heating: { id: 'heating', type: 'HEATING' } },
  };
  assert.throws(capture, /mehrere/i);
  const remove = (id) => plugin._handleSystemEvent({
    body: { eventTransaction: { events: { '0': { pushEventType: 'DEVICE_REMOVED', id } } } },
  });
  remove('one');
  assert.equal(plugin._heatingGroupForDevice('local').id, 'heating');
  remove('two');
  assert.throws(capture, /nicht.*gefunden/);
});

const silentLogger = { info() {}, warn() {}, error() {} };

function thermostatConfig(overrides = {}) {
  return {
    enabled: true,
    url: 'https://calendar.test/feed.ics',
    keyword: '',
    target: HEATING_GROUP_TARGET,
    value: 21,
    fetchEveryHours: 1,
    ...overrides,
  };
}

test('calendar starts with lead time, follows calendar changes without rewriting, and restores at the end', async () => {
  const start = new Date('2026-12-12T20:00:00.000Z');
  const preheat = new Date('2026-12-12T19:45:00.000Z');
  let eventEnd = new Date('2026-12-12T20:30:25.000Z');
  const expectedEnd = new Date('2026-12-12T20:40:25.000Z');
  const laterEnd = new Date('2026-12-12T21:10:00.000Z');
  const device = { deviceId: 'virtual-thermostat' };
  const config = thermostatConfig({
    leadEnabled: true, leadMinutes: 15, trailEnabled: true, trailMinutes: 10,
  });
  const writes = [];
  let value = 18;
  let state = { version: 1, devices: {} };
  const originalLoadEvents = calendar.loadEvents;
  calendar.loadEvents = async () => ({
    ok: true,
    events: [{ uid: 'event-1', summary: 'Test', start, end: eventEnd }],
  });

  const scheduler = calendarScheduler.create({
    getDevices: () => [device],
    getConfig: () => config,
    readValue: () => value,
    writeValue: async (_deviceId, _target, next) => { value = next; writes.push(next); },
    captureState: () => ({ controlMode: 'AUTOMATIC' }),
    loadState: () => state,
    saveState: (newState) => { state = newState; },
    logger: silentLogger,
  });

  try {
    await scheduler.tick(new Date(preheat.getTime() - 60_000));
    assert.deepEqual(writes, []);
    await scheduler.tick(preheat);
    assert.deepEqual(writes, [21]);
    assert.equal(state.devices[device.deviceId].endsAt, expectedEnd.getTime());
    assert.equal(state.devices[device.deviceId].controlMode, 'AUTOMATIC');

    await scheduler.tick(start);
    assert.deepEqual(writes, [21], 'No rewrite while the meeting runs');

    eventEnd = new Date('2026-12-12T21:00:00.000Z');
    await scheduler.refreshDevice(device.deviceId, new Date(start.getTime() + 60_000));
    assert.deepEqual(writes, [21], 'A longer calendar end needs no new write');
    assert.equal(state.devices[device.deviceId].endsAt, laterEnd.getTime());

    eventEnd = new Date('2026-12-12T20:45:00.000Z');
    await scheduler.tick(new Date('2026-12-12T20:50:00.000Z'));
    assert.equal(state.devices[device.deviceId].endsAt,
      new Date('2026-12-12T20:55:00.000Z').getTime());

    await scheduler.tick(new Date('2026-12-12T20:56:00.000Z'));
    assert.deepEqual(writes, [21, 18], 'The previous setpoint is restored');
    assert.deepEqual(state.devices, {});
  } finally {
    calendar.loadEvents = originalLoadEvents;
  }
});

test('calendar keeps one activation across overlapping and back-to-back events', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);
  const events = [
    { uid: 'd', summary: 'D', start: at('10:15'), end: at('10:45') },
    { uid: 'a', summary: 'A', start: at('10:00'), end: at('11:00') },
    { uid: 'b', summary: 'B', start: at('11:00'), end: at('12:00') },
    { uid: 'c', summary: 'C', start: at('12:45'), end: at('13:00') },
    { uid: 'e', summary: 'E', start: at('14:00'), end: at('15:00') },
  ];
  const writes = [];
  const errors = [];
  let value = 18;
  let state = { version: 1, devices: {} };
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));

  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId: 'virtual-thermostat' }],
    getConfig: () => thermostatConfig({ leadEnabled: true, leadMinutes: 30 }),
    readValue: () => value,
    writeValue: async (_deviceId, _target, next) => { value = next; writes.push(next); },
    loadState: () => state,
    saveState: (newState) => { state = newState; },
    logger: { info() {}, warn() {}, error: (...args) => errors.push(args.join(' ')) },
  });

  // Windows: A 09:30-11:00, D 09:45-10:45 (inside A), B 10:30-12:00, C 12:15-13:00, E 13:30-15:00
  for (const [time, expectedWrites, summary] of [
    ['09:30', [21], 'A'],
    ['09:45', [21], 'A'],
    ['10:29', [21], 'A'],
    ['10:30', [21], 'B'],
    ['11:00', [21], 'B'],
    ['11:58', [21], 'B'],
  ]) {
    await scheduler.tick(at(time));
    assert.deepEqual(writes, expectedWrites, time);
    assert.equal(state.devices['virtual-thermostat'].summary, summary, time);
  }

  // Back-to-back meeting B ends; the next meeting starts a new activation
  await scheduler.tick(at('12:00'));
  assert.deepEqual(writes, [21, 18]);
  assert.deepEqual(state.devices, {});
  await scheduler.tick(at('12:15'));
  assert.deepEqual(writes, [21, 18, 21]);
  await scheduler.tick(at('13:30'));
  assert.deepEqual(writes, [21, 18, 21], 'E extends the set value without a new write');
  assert.equal(state.devices['virtual-thermostat'].summary, 'E');
  await scheduler.tick(at('15:00'));
  assert.deepEqual(writes, [21, 18, 21, 18]);
  assert.deepEqual(errors, []);
});

test('calendar keeps a value changed by hand and skips the restore', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);
  let events = [{ uid: 'a', summary: 'A', start: at('10:00'), end: at('12:00') }];
  const writes = [];
  let value = 18;
  let state = { version: 1, devices: {} };
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));

  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId: 'virtual-thermostat' }],
    getConfig: () => thermostatConfig(),
    readValue: () => value,
    writeValue: async (_deviceId, _target, next) => { value = next; writes.push(next); },
    loadState: () => state,
    saveState: (newState) => { state = newState; },
    logger: silentLogger,
  });

  await scheduler.tick(at('10:00'));
  assert.deepEqual(writes, [21]);

  // Someone changes the setpoint by hand during the meeting
  value = 23;
  await scheduler.tick(at('10:30'));
  await scheduler.tick(at('11:30'));
  assert.deepEqual(writes, [21], 'The manual value is not overwritten');

  await scheduler.tick(at('12:00'));
  assert.deepEqual(writes, [21], 'The manual value is not restored away');
  assert.deepEqual(state.devices, {});
});

test('calendar refresh starts newly discovered meetings throughout the effective window', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);
  for (const [phase, time, leadEnabled, useRefreshAll] of [
    ['lead time', '09:45', true, false],
    ['meeting without lead time', '10:30', false, true],
    ['trail time', '11:05', true, false],
  ]) {
    await t.test(phase, async (t) => {
      const deviceId = 'virtual-thermostat';
      const config = thermostatConfig({
        leadEnabled, leadMinutes: 30, trailEnabled: true, trailMinutes: 10,
      });
      let events = [];
      let value = 18;
      let state = { version: 1, devices: {} };
      const writes = [];
      t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));
      const scheduler = calendarScheduler.create({
        getDevices: () => [{ deviceId }],
        getConfig: () => config,
        readValue: () => value,
        writeValue: async (_deviceId, _target, next) => { value = next; writes.push(next); },
        loadState: () => structuredClone(state),
        saveState: (newState) => { state = newState; },
        logger: silentLogger,
      });

      await scheduler.tick(at('09:00'));
      events = [{ uid: 'meeting', summary: 'Meeting', start: at('10:00'), end: at('11:00') }];
      await scheduler.refreshDevice(deviceId, at('09:15'));
      assert.deepEqual(writes, [], 'Do not start before the effective window');

      if (useRefreshAll) await scheduler.refreshAll(at(time));
      else await scheduler.refreshDevice(deviceId, at(time));
      assert.deepEqual(writes, [21], 'Start directly at refresh, without a tick');
      assert.equal(state.devices[deviceId].endsAt, at('11:10').getTime());

      await scheduler.refreshDevice(deviceId, at(time));
      await scheduler.tick(at(time));
      assert.deepEqual(writes, [21], 'No duplicate activation after refresh');

      // The persisted activation has expired without a tick; the next refresh
      // adopts the current meeting's end directly, without rewriting the value.
      events = [{ uid: 'next', summary: 'Next', start: at('12:00'), end: at('13:00') }];
      await scheduler.refreshAll(at('12:15'));
      assert.equal(state.devices[deviceId].summary, 'Next');
      assert.equal(state.devices[deviceId].endsAt, at('13:10').getTime());
      assert.deepEqual(writes, [21], 'The set value continues across back-to-back meetings');

      await scheduler.tick(at('12:15'));
      assert.deepEqual(writes, [21], 'No duplicate write on the next tick');

      await scheduler.tick(at('13:10'));
      assert.deepEqual(writes, [21, 18]);
      assert.deepEqual(state.devices, {});
    });
  }
});

test('calendar restores a deleted or moved meeting on the next tick', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}.000Z`);
  for (const [change, replacement] of [
    ['deleted', []],
    ['moved later', [{ uid: 'meeting', summary: 'Meeting', start: at('13:00:00'), end: at('14:00:00') }]],
    ['moved earlier', [{ uid: 'meeting', summary: 'Meeting', start: at('08:00:00'), end: at('09:00:00') }]],
  ]) {
    await t.test(change, async (t) => {
      const deviceId = 'virtual-thermostat';
      const config = thermostatConfig({ leadEnabled: true, leadMinutes: 30 });
      let events = [{ uid: 'meeting', summary: 'Meeting', start: at('10:00:00'), end: at('12:00:00') }];
      let value = 18;
      let state = { version: 1, devices: {} };
      const writes = [];
      t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));
      const scheduler = calendarScheduler.create({
        getDevices: () => [{ deviceId }],
        getConfig: () => config,
        readValue: () => value,
        writeValue: async (_deviceId, _target, next) => { value = next; writes.push(next); },
        loadState: () => structuredClone(state),
        saveState: (newState) => { state = newState; },
        logger: silentLogger,
      });

      await scheduler.tick(at('09:45:00'));
      assert.deepEqual(writes, [21]);
      events = replacement;
      await scheduler.refreshDevice(deviceId, at('09:46:05'));
      assert.deepEqual(writes, [21, 18], 'The refresh restores the previous setpoint directly');
      assert.deepEqual(state.devices, {});

      await scheduler.tick(at('09:47:00'));
      assert.deepEqual(writes, [21, 18], 'The next tick changes nothing further');

      if (change === 'moved later') {
        await scheduler.refreshDevice(deviceId, at('12:45:00'));
        assert.deepEqual(writes, [21, 18, 21], 'Reactivate in the shifted meeting lead window');
        assert.equal(state.devices[deviceId].endsAt, at('14:00:00').getTime());
      }
    });
  }
});

test('calendar write failures are retried on the next tick and preserve the state', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);
  const deviceId = 'virtual-thermostat';
  const config = thermostatConfig({ leadEnabled: true, leadMinutes: 30 });
  let events = [{ uid: 'meeting', summary: 'Meeting', start: at('10:00'), end: at('12:00') }];
  let failWrite = false;
  let value = 18;
  let state = { version: 1, devices: {} };
  const writes = [];
  const errors = [];
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));
  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId }],
    getConfig: () => config,
    readValue: () => value,
    writeValue: async (_deviceId, _target, next) => {
      if (failWrite) throw new Error('HCU unavailable');
      value = next;
      writes.push(next);
    },
    loadState: () => structuredClone(state),
    saveState: (newState) => { state = newState; },
    logger: { info() {}, warn() {}, error: (...args) => errors.push(args.join(' ')) },
  });

  await scheduler.tick(at('09:45'));
  assert.deepEqual(writes, [21]);

  // A calendar outage must not touch the running activation
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: false, error: 'Calendar unavailable' }));
  await scheduler.refreshDevice(deviceId, at('09:46'));
  await scheduler.tick(at('09:47'));
  assert.deepEqual(writes, [21]);
  assert.equal(state.devices[deviceId].endsAt, at('12:00').getTime());

  // A deleted meeting restores at the refresh; a failed HCU write retries on
  // the next tick
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events: [] }));
  failWrite = true;
  await scheduler.refreshDevice(deviceId, at('09:48'));
  assert.deepEqual(writes, [21], 'The failed restore write is not counted');
  assert.ok(state.devices[deviceId], 'The state survives a failed restore');
  assert.match(errors[errors.length - 1], /HCU unavailable/);

  failWrite = false;
  await scheduler.tick(at('09:49'));
  assert.deepEqual(writes, [21, 18]);
  assert.deepEqual(state.devices, {});

  // A failed activation starts on the next tick without duplicates
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));
  events = [{ uid: 'meeting', summary: 'Meeting', start: at('10:00'), end: at('12:00') }];
  failWrite = true;
  await scheduler.refreshDevice(deviceId, at('09:55'));
  assert.deepEqual(writes, [21, 18], 'The failed activation write is not counted');
  assert.deepEqual(state.devices, {});
  await scheduler.tick(at('09:55'));
  assert.deepEqual(writes, [21, 18], 'The tick retries without duplicates');
  failWrite = false;
  await scheduler.tick(at('09:56'));
  assert.deepEqual(writes, [21, 18, 21]);
  assert.equal(state.devices[deviceId].endsAt, at('12:00').getTime());
});

test('calendar refresh and a concurrent tick do not activate the same meeting twice', async (t) => {
  const at = (time) => new Date(`2026-12-14T${time}:00.000Z`);
  const deviceId = 'virtual-thermostat';
  const config = thermostatConfig({ leadEnabled: true, leadMinutes: 30 });
  let events = [];
  let value = 18;
  let state = { version: 1, devices: {} };
  let writes = 0;
  let requestStarted;
  let confirmRequest;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  const confirmed = new Promise((resolve) => { confirmRequest = resolve; });
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));
  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId }],
    getConfig: () => config,
    readValue: () => value,
    writeValue: async (_deviceId, _target, next) => {
      if (writes === 0) {
        requestStarted();
        await confirmed;
      }
      value = next;
      writes++;
    },
    loadState: () => structuredClone(state),
    saveState: (newState) => { state = newState; },
    logger: silentLogger,
  });

  await scheduler.tick(at('09:00'));
  events = [{ uid: 'meeting', summary: 'Meeting', start: at('10:00'), end: at('11:00') }];
  const refresh = scheduler.refreshDevice(deviceId, at('09:45'));
  await started;
  const tick = scheduler.tick(at('09:45'));
  confirmRequest();
  await Promise.all([refresh, tick]);
  assert.equal(writes, 1);
  assert.equal(state.devices[deviceId].endsAt, at('11:00').getTime());
});

test('calendar refreshDevice and refreshAll default now and restore when disabled or target cleared', async (t) => {
  const deviceId = 'virtual-thermostat';
  const cfg = {
    ...mappings.validateCalendar({
      enabled: true,
      url: 'https://calendar.test/default-now.ics',
      target: HEATING_GROUP_TARGET,
      value: 22,
      fetchHour: 3,
    }, 'THERMOSTAT').config,
  };
  let value = 18;
  let writes = 0;
  let restores = 0;
  let state = { version: 1, devices: {} };
  const silent = { info() {}, warn() {}, error() {}, debug() {} };

  t.mock.method(calendar, 'loadEvents', async (_url, from, to) => {
    assert.ok(from instanceof Date && !Number.isNaN(from.getTime()));
    assert.ok(to instanceof Date && !Number.isNaN(to.getTime()));
    const nowMs = Date.now();
    return {
      ok: true,
      events: [{
        uid: 'evt-now',
        summary: 'Now Event',
        start: new Date(nowMs - 5 * 60_000),
        end: new Date(nowMs + 25 * 60_000),
      }],
    };
  });

  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId }],
    getConfig: () => cfg,
    readValue: () => value,
    writeValue: async (_id, _target, next) => {
      value = next;
      writes++;
    },
    captureState: () => ({ controlMode: 'AUTOMATIC' }),
    restoreValue: async (_id, stored) => {
      restores++;
      value = stored.previous;
    },
    loadState: () => state,
    saveState: (next) => { state = next; },
    logger: silent,
  });

  const single = await scheduler.refreshDevice(deviceId);
  assert.equal(single.ok, true);
  assert.equal(writes, 1);
  assert.equal(state.devices[deviceId].applied, 22);

  const all = await scheduler.refreshAll();
  assert.equal(all, 1);
  assert.equal(writes, 1, 'refreshAll reuses active window without rewriting');

  cfg.enabled = false;
  const disabled = await scheduler.refreshDevice(deviceId);
  assert.equal(disabled.ok, false);
  assert.equal(restores, 1);
  assert.equal(value, 18);
  assert.deepEqual(state.devices, {});

  // Reactivate, then clear cfg.target while active -> tick must restore
  cfg.enabled = true;
  await scheduler.refreshDevice(deviceId);
  assert.equal(writes, 2);
  assert.equal(value, 22);

  cfg.target = '';
  await scheduler.tick();
  assert.equal(restores, 2);
  assert.equal(value, 18);
  assert.deepEqual(state.devices, {});
});

test('calendar tick preserves persisted active state until calendar cache is populated', async (t) => {
  const at = (hour, min) => new Date(2026, 11, 15, hour, min, 0, 0);
  const deviceId = 'virtual-thermostat';
  let value = 22;
  let restores = 0;
  let loadCalls = 0;
  let state = {
    version: 1,
    devices: {
      [deviceId]: {
        target: HEATING_GROUP_TARGET,
        applied: 22,
        previous: 18,
        controlMode: 'AUTOMATIC',
        eventKey: 'evt-persisted::1',
        summary: 'Persisted',
        endsAt: at(11, 0).getTime(),
      },
    },
  };
  const cfg = {
    ...mappings.validateCalendar({
      enabled: true,
      url: 'https://calendar.test/unfetched.ics',
      target: HEATING_GROUP_TARGET,
      value: 22,
      fetchHour: 23,
    }, 'THERMOSTAT').config,
  };

  t.mock.method(calendar, 'loadEvents', async () => {
    loadCalls++;
    return { ok: true, events: [] };
  });

  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId }],
    getConfig: () => cfg,
    readValue: () => value,
    writeValue: async (_id, _target, next) => { value = next; },
    restoreValue: async (_id, stored) => {
      restores++;
      value = stored.previous;
    },
    loadState: () => state,
    saveState: (next) => { state = next; },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });

  // Before daily fetchHour, tick does not fetch and cache stays unfetched
  await scheduler.tick(at(10, 30));
  assert.equal(loadCalls, 0);
  assert.equal(restores, 0);
  assert.ok(state.devices[deviceId], 'Unfetched cache does not trigger premature restore');

  // Even after the persisted event end time, unfetched cache must wait for first fetch
  await scheduler.applyAll(at(11, 15));
  assert.equal(restores, 0);
  assert.ok(state.devices[deviceId]);

  await scheduler.refreshDevice(deviceId, at(10, 35));
  assert.equal(restores, 1, 'After successful fetch with no events, active entry restores');
  assert.deepEqual(state.devices, {});
});

test('calendarScheduler loadState/saveState isolate stateCache and failed writes/restores do not corrupt disk state', async (t) => {
  let diskJson = null;
  let diskMtime = 0;
  let writeCount = 0;

  t.mock.method(fs, 'mkdirSync', () => {});
  t.mock.method(fs, 'statSync', () => {
    if (diskJson === null) {
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
    return { mtimeMs: diskMtime };
  });
  t.mock.method(fs, 'readFileSync', () => diskJson);
  t.mock.method(fs, 'writeFileSync', (_file, content) => {
    diskJson = content;
    diskMtime += 1000;
    writeCount++;
  });

  const at = (time) => new Date(`2026-12-16T${time}:00.000Z`);
  let events = [{ uid: 'e1', summary: 'Warm', start: at('10:00'), end: at('11:00') }];
  t.mock.method(calendar, 'loadEvents', async () => ({ ok: true, events }));

  const cfg = {
    ...mappings.validateCalendar({
      enabled: true,
      url: 'https://calendar.test/cache.ics',
      target: HEATING_GROUP_TARGET,
      value: 23,
      fetchHour: 23,
    }, 'THERMOSTAT').config,
  };

  let failWrite = true;
  let failRestore = true;
  const errors = [];
  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId: 'virtual-thermostat' }],
    getConfig: () => cfg,
    readValue: () => 23,
    writeValue: async () => {
      if (failWrite) throw new Error('HCU busy');
    },
    captureState: () => ({ controlMode: 'AUTOMATIC' }),
    restoreValue: async (_id, stored) => {
      // Mutate stored object to verify stateCache clone isolation if restore throws
      stored.summary = 'CORRUPTED';
      if (failRestore) throw new Error('Restore failed');
    },
    logger: { info() {}, warn() {}, error: (msg) => errors.push(msg), debug() {} },
  });

  // Reset any in-memory stateCache cleanly under mocked ENOENT
  assert.equal(scheduler.status('virtual-thermostat').active, null);

  await scheduler.refreshDevice('virtual-thermostat', at('10:15'));
  assert.equal(errors.length, 1);
  assert.equal(writeCount, 0);
  assert.equal(scheduler.status('virtual-thermostat').active, null);

  failWrite = false;
  await scheduler.tick(at('10:16'));
  assert.equal(writeCount, 1);
  assert.equal(scheduler.status('virtual-thermostat').active.applied, 23);
  assert.equal(scheduler.status('virtual-thermostat').active.summary, 'Warm');

  // Now fail restore after mutating stored: stateCache & disk must stay uncorrupted
  events = [];
  await scheduler.refreshDevice('virtual-thermostat', at('11:05'));
  assert.equal(errors.length, 2);
  assert.equal(writeCount, 1);
  assert.equal(scheduler.status('virtual-thermostat').active.summary, 'Warm');
  assert.equal(JSON.parse(diskJson).devices['virtual-thermostat'].summary, 'Warm');

  // Once HCU recovers, next tick restores cleanly and persists empty state
  failRestore = false;
  await scheduler.tick(at('11:06'));
  assert.equal(writeCount, 2);
  assert.equal(scheduler.status('virtual-thermostat').active, null);
  assert.deepEqual(JSON.parse(diskJson).devices, {});
});

test('calendar target switch restores old target cleanly and logs restoreValue detail', async (t) => {
  const at = (time) => new Date(`2026-12-17T${time}:00.000Z`);
  const deviceId = 'virtual-thermostat';
  const cfg = {
    ...mappings.validateCalendar({
      enabled: true,
      url: 'https://calendar.test/switch.ics',
      target: HEATING_GROUP_TARGET,
      value: 23,
      fetchHour: 23,
    }, 'THERMOSTAT').config,
  };

  const ops = [];
  const logs = [];
  const values = {
    [HEATING_GROUP_TARGET]: 18,
    'thermostat.setPointTemperature': 17,
  };
  let controlMode = 'AUTOMATIC';
  let state = { version: 1, devices: {} };

  t.mock.method(calendar, 'loadEvents', async () => ({
    ok: true,
    events: [{ uid: 'evt-sw', summary: 'Switch', start: at('10:00'), end: at('11:00') }],
  }));

  const scheduler = calendarScheduler.create({
    getDevices: () => [{ deviceId }],
    getConfig: () => cfg,
    readValue: (_id, target) => values[target],
    writeValue: async (_id, target, next) => {
      values[target] = next;
      ops.push(['write', target, next]);
    },
    captureState: (_id, target) => target === HEATING_GROUP_TARGET ? { controlMode } : undefined,
    restoreValue: async (_id, stored) => {
      ops.push(['restore', stored.target, stored.controlMode ?? stored.previous]);
      if (stored.target === HEATING_GROUP_TARGET && stored.controlMode === 'AUTOMATIC') {
        controlMode = 'AUTOMATIC';
        return `${stored.target} zurueck auf AUTOMATIC.`;
      }
      values[stored.target] = stored.previous;
    },
    loadState: () => state,
    saveState: (next) => { state = next; },
    logger: { info: (msg) => logs.push(msg), warn() {}, error() {}, debug() {} },
  });

  await scheduler.refreshDevice(deviceId, at('10:15'));
  assert.deepEqual(ops, [['write', HEATING_GROUP_TARGET, 23]]);

  cfg.target = 'thermostat.setPointTemperature';
  cfg.value = 24;
  await scheduler.tick(at('10:20'));

  assert.deepEqual(ops, [
    ['write', HEATING_GROUP_TARGET, 23],
    ['restore', HEATING_GROUP_TARGET, 'AUTOMATIC'],
    ['write', 'thermostat.setPointTemperature', 24],
  ]);
  assert.equal(state.devices[deviceId].target, 'thermostat.setPointTemperature');
  assert.equal(state.devices[deviceId].applied, 24);
  assert.ok(logs.some((line) => line.includes(`${HEATING_GROUP_TARGET} zurueck auf AUTOMATIC.`)));
  assert.ok(!logs.some((line) => line.includes(`${HEATING_GROUP_TARGET} zurueck auf 18.`)));
});

test('plugin hardens HCU request lifecycle, state retry, DEVICE_REMOVED, and AUTOMATIC mode overwrites', async () => {
  const deviceId = 'virtual-thermostat';
  const groupId = 'heating-group';
  const hcuThermostat = {
    id: 'hcu-dev-1',
    type: 'PLUGIN_EXTERNAL',
    pluginDeviceType: 'THERMOSTAT',
    pluginId: 'test.plugin',
    pluginDeviceId: deviceId,
    functionalChannels: {
      1: { groups: ['room-1'] },
    },
  };
  const hcuGroups = {
    'room-1': { id: 'room-1', type: 'META' },
    [groupId]: {
      id: groupId,
      type: 'HEATING',
      metaGroupId: 'room-1',
      setPointTemperature: 21,
      controlMode: 'AUTOMATIC',
    },
  };

  const plugin = Object.create(Plugin.prototype);
  plugin._lang = 'en';
  plugin.pluginId = 'test.plugin';
  plugin._ws = null;
  plugin._pendingHmipRequests = new Map();
  plugin._hmipSystemState = {
    devices: { [hcuThermostat.id]: hcuThermostat },
    groups: structuredClone(hcuGroups),
  };

  const disconnectedPromise = plugin._setHeatingGroupControlMode(deviceId, 'AUTOMATIC');
  await assert.rejects(disconnectedPromise, /Keine Verbindung zur HCU/);

  const openSent = [];
  plugin._ws = { readyState: WebSocket.OPEN };
  plugin._send = (msg) => openSent.push(msg);
  const restoreDetailPromise = plugin._restoreCalendarValue(deviceId, {
    target: HEATING_GROUP_TARGET,
    previous: 18,
    controlMode: 'AUTOMATIC',
  });
  assert.equal(openSent[0].body.path, '/hmip/group/heating/setControlMode');
  plugin._handleSystemResponse({ id: openSent[0].id, body: { code: 200 } });
  const restoreDetail = await restoreDetailPromise;
  assert.equal(restoreDetail, `${HEATING_GROUP_TARGET} zurueck auf AUTOMATIC.`);
  assert.equal(plugin._hmipSystemState.groups[groupId].controlMode, 'AUTOMATIC');

  const errReq = plugin._setHeatingGroupControlMode(deviceId, 'AUTOMATIC');
  plugin._handleSystemResponse({
    id: openSent[1].id,
    body: { code: 400, body: { errorCode: 'INVALID_NUMBER_PARAMETER_VALUE' } },
  });
  await assert.rejects(errReq, /ConnectAPI-Antwortcode 400 \(INVALID_NUMBER_PARAMETER_VALUE\)/);

  plugin._stopping = false;
  plugin._scheduleReconnect = () => {};
  const inflight = plugin._setHeatingGroupControlMode(deviceId, 'AUTOMATIC');
  plugin._systemStateRequestId = 'sys-inflight';
  plugin._onClose(1006, Buffer.from('reset'));
  assert.equal(plugin._hmipSystemState, null);
  assert.equal(plugin._systemStateRequestId, null);
  await assert.rejects(inflight, /Verbindung zur HCU getrennt/);

  const origGetAll = fakeDevices.getAll;
  let applyAllCalls = 0;
  try {
    fakeDevices.getAll = () => [];
    plugin._ws = { readyState: WebSocket.OPEN };
    plugin._systemStateRetryTimer = null;
    plugin._systemStateRequestId = 'sys-fail';
    plugin._calendar = {
      applyAll: async () => { applyAllCalls++; },
    };

    plugin._handleSystemResponse({
      id: 'sys-fail',
      body: { code: 503, body: { errorCode: 'BUSY' } },
    });
    assert.ok(plugin._systemStateRetryTimer, 'Failed getSystemState schedules retry');
    assert.equal(plugin._systemStateRequestId, null);

    plugin._systemStateRequestId = 'sys-ok';
    plugin._handleSystemResponse({
      id: 'sys-ok',
      body: {
        code: 200,
        body: {
          devices: { [hcuThermostat.id]: hcuThermostat },
          groups: structuredClone(hcuGroups),
        },
      },
    });
    assert.equal(plugin._systemStateRetryTimer, null, 'Successful getSystemState clears retry timer');
    assert.equal(applyAllCalls, 1, 'Successful getSystemState catches up calendar state');
  } finally {
    plugin._clearSystemStateRetry();
    fakeDevices.getAll = origGetAll;
  }

  plugin._hmipSystemState = {};
  plugin._handleSystemEvent({
    body: {
      eventTransaction: {
        events: {
          0: { pushEventType: 'DEVICE_REMOVED', id: 'missing-device' },
        },
      },
    },
  });

  const origGetById = fakeDevices.getById;
  const origGetRules = mappings.getRules;
  const sentTempCalls = [];
  try {
    fakeDevices.getById = (id) => id === deviceId
      ? { deviceId, deviceType: 'THERMOSTAT', features: [] }
      : null;
    mappings.getRules = () => [{
      externalName: 'temperature',
      externalValue: 'set',
      passThrough: false,
      target: HEATING_GROUP_TARGET,
      targetValue: 21,
    }];
    plugin._hmipSystemState = {
      devices: { [hcuThermostat.id]: hcuThermostat },
      groups: structuredClone(hcuGroups),
    };
    plugin._send = (msg) => {
      sentTempCalls.push(msg);
      queueMicrotask(() => plugin._handleSystemResponse({ id: msg.id, body: { code: 200 } }));
    };

    const first = await plugin._applyIncomingData(deviceId, { temperature: 'set' });
    assert.equal(first.applied.length, 1);
    assert.equal(sentTempCalls.length, 1, 'Writes 21 even though setpoint is 21 because mode is AUTOMATIC');
    assert.equal(plugin._hmipSystemState.groups[groupId].controlMode, 'MANUAL');

    const second = await plugin._applyIncomingData(deviceId, { temperature: 'set' });
    assert.equal(second.applied.length, 1);
    assert.equal(sentTempCalls.length, 1, 'Skips duplicate write once mode is MANUAL and setpoint is 21');
  } finally {
    fakeDevices.getById = origGetById;
    mappings.getRules = origGetRules;
  }
});
