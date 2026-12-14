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

test('calendar preheats, extends Party Mode only for a later deadline, and never restores locally', async () => {
  const start = new Date('2026-12-12T20:00:00.000Z');
  const preheat = new Date('2026-12-12T19:45:00.000Z');
  let eventEnd = new Date('2026-12-12T20:30:25.000Z');
  const requestedEnd = new Date('2026-12-12T20:41:00.000Z');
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

    eventEnd = new Date('2026-12-12T21:00:00.000Z');
    const extendedEnd = new Date('2026-12-12T21:10:00.000Z');
    await scheduler.refreshDevice(device.deviceId);
    await scheduler.tick(start);
    await scheduler.tick(requestedEnd);
    assert.deepEqual(calls.map((args) => args[3]), [requestedEnd, extendedEnd]);
    assert.equal(state.devices[device.deviceId].endsAt, extendedEnd.getTime());

    eventEnd = requestedEnd;
    await scheduler.refreshDevice(device.deviceId);
    await scheduler.tick(requestedEnd);
    await scheduler.tick(extendedEnd);
    assert.equal(calls.length, 2);
    assert.deepEqual(writes, []);
    assert.deepEqual(state.devices, {});
  } finally {
    calendar.loadEvents = originalLoadEvents;
  }
});
