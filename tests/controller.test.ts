import { expect, it, vi } from 'vitest';
import { packet } from '../electron/bmap';
import { Controller } from '../electron/controller';
import { defaultPreferences } from '../src/shared/types';
import { FakeTransport, modeProfile } from './fake-transport';
const connect = (controller: Controller) => controller.execute({ type: 'connect', address: '00:00:00:00:00:45', confirmedQc45: true });
it('keeps UI semantics consistent when the headphones report reversed preset slots', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport();
  transport.modeProfiles = [modeProfile(0, 2, 10), modeProfile(1, 1, 0)];
  transport.fields.set('31.3', Buffer.from([1]));
  const controller = new Controller(transport, defaultPreferences, () => {});
  try {
    await controller.start(); const connecting = connect(controller); await vi.advanceTimersByTimeAsync(2500); await connecting;
    expect(controller.state.settings.mode).toBe(0);
    const aware = controller.execute({ type: 'mode', value: 1 }); await vi.advanceTimersByTimeAsync(2500);
    expect(await aware).toEqual({ ok: true }); expect(transport.fields.get('31.3')![0]).toBe(0); expect(controller.state.settings.mode).toBe(1);
    transport.fields.set('31.3', Buffer.from([1])); transport.emit('data', packet(31, 3, 3, [1]).toString('hex'));
    expect(controller.state.settings.mode).toBe(0);
    transport.fields.set('31.3', Buffer.from([0])); await vi.advanceTimersByTimeAsync(15200);
    expect(controller.state.settings.mode).toBe(1);
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('broadcasts physical Quiet/Aware changes to all views without writeback or duplicate updates', async () => {
  const transport = new FakeTransport(); const controller = new Controller(transport, defaultPreferences, () => {});
  try {
    await controller.execute({ type: 'discover' }); await connect(controller);
    const desktop = vi.fn(), widget = vi.fn(); controller.on('state', desktop); controller.on('state', widget);
    const count = transport.writes.length;
    transport.emit('data', packet(31, 3, 3, [1]).toString('hex'));
    expect(desktop.mock.calls.at(-1)![0].settings.mode).toBe(1); expect(widget.mock.calls.at(-1)![0].settings.mode).toBe(1);
    expect(controller.state.busy).toBe(null); expect(transport.writes).toHaveLength(count);
    transport.emit('data', packet(31, 3, 3, [1]).toString('hex'));
    expect(desktop).toHaveBeenCalledTimes(1);
    transport.emit('data', packet(31, 3, 3, [0]).toString('hex'));
    expect(controller.state.settings.mode).toBe(0); expect(widget).toHaveBeenCalledTimes(2);
    transport.emit('disconnected'); transport.emit('data', packet(31, 3, 3, [1]).toString('hex'));
    expect(controller.state.settings.mode).toBe(null);
  } finally { controller.stop(); }
});
it('keeps a newer button notification when a full refresh finishes', async () => {
  const transport = new FakeTransport(); const controller = new Controller(transport, defaultPreferences, () => {});
  try {
    await controller.execute({ type: 'discover' }); await connect(controller);
    transport.beforeReply = request => {
      if (request[0] === 1 && request[1] === 7) {
        transport.fields.set('31.3', Buffer.from([1])); transport.emit('data', packet(31, 3, 3, [1]).toString('hex'));
      }
    };
    expect((await controller.execute({ type: 'refresh' })).ok).toBe(true);
    expect(controller.state.settings.mode).toBe(1);
  } finally { controller.stop(); }
});
it('silently polls mode when firmware sends no button notification, then stops polling on shutdown', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport(); const controller = new Controller(transport, defaultPreferences, () => {});
  try {
    await controller.start(); const connecting = connect(controller); await vi.advanceTimersByTimeAsync(2500); expect((await connecting).ok).toBe(true);
    const updates = vi.fn(); controller.on('state', updates); const count = transport.writes.length;
    transport.fields.set('31.3', Buffer.from([1])); await vi.advanceTimersByTimeAsync(15000);
    expect(controller.state.settings.mode).toBe(1); expect(controller.state.busy).toBe(null); expect(controller.state.error).toBe(null);
    const modeUpdates = updates.mock.calls.filter(([state]) => state.settings.mode === 1); expect(modeUpdates).toHaveLength(1); expect(modeUpdates[0][0].busy).toBe(null);
    expect(transport.writes.slice(count).map(p => p.toString('hex'))).toEqual(['1f030100']);
    await vi.advanceTimersByTimeAsync(1000); expect(updates.mock.calls.filter(([state]) => state.settings.mode === 1)).toHaveLength(1);
    controller.stop(); const stoppedCount = transport.writes.length; await vi.advanceTimersByTimeAsync(5000);
    expect(transport.writes).toHaveLength(stoppedCount);
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('queues a user setting change behind a delayed background mode read', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport(); const controller = new Controller(transport, defaultPreferences, () => {});
  try {
    await controller.start(); const connecting = connect(controller); await vi.advanceTimersByTimeAsync(2500); await connecting;
    transport.replyDelayMs = 300; await vi.advanceTimersByTimeAsync(15001);
    expect(transport.writes.at(-1)!.toString('hex')).toBe('1f030100'); expect(controller.state.busy).toBe(null);
    const changing = controller.execute({ type: 'mode', value: 1 }); await vi.advanceTimersByTimeAsync(4500);
    expect(await changing).toEqual({ ok: true }); expect(controller.state.settings.mode).toBe(1); expect(controller.state.error).toBe(null);
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('keeps settings connected when audio is unavailable, and clears controls on transport loss', async () => {
  const transport = new FakeTransport(); transport.audioReady = false;
  const controller = new Controller(transport, defaultPreferences, () => {}); controller.audioSettleMs = 0;
  try {
    await controller.execute({ type: 'discover' });
    const result = await controller.execute({ type: 'connect', address: '00:00:00:00:00:45', confirmedQc45: true });
    expect(result.ok).toBe(true); expect(controller.state.connection).toBe('connected'); expect(controller.state.audio.available).toBe(false); expect(controller.state.settings.battery).toBe(78);
    transport.emit('disconnected'); expect(controller.state.connection).toBe('disconnected'); expect(controller.state.settings.multipoint).toBe(null); expect(controller.state.settings.battery).toBe(null);
  } finally { controller.stop(); }
});
it('requires confirmation for a device whose product ID is unknown', async () => {
  const transport = new FakeTransport(); transport.productId = 0;
  const controller = new Controller(transport, defaultPreferences, () => {});
  await controller.execute({ type: 'discover' });
  expect((await controller.execute({ type: 'connect', address: '00:00:00:00:00:45', confirmedQc45: false })).ok).toBe(false);
  expect(transport.writes).toHaveLength(0); controller.stop();
});
it('switches an active control connection and routes subsequent volume to the new headphones', async () => {
  const transport = new FakeTransport(); const save = vi.fn();
  const controller = new Controller(transport, defaultPreferences, save);
  try {
    await controller.execute({ type: 'discover' }); await connect(controller);
    const second = { name: 'Travel QC45', address: '00:00:00:00:00:46', productId: 0x4039, connected: false };
    controller.state.devices.push(second);
    const before = transport.nativeRequests.length;
    expect(await controller.execute({ type: 'connect', address: second.address, confirmedQc45: true })).toEqual({ ok: true });
    const requests = transport.nativeRequests.slice(before);
    expect(requests.findIndex(r => r.method === 'close')).toBeLessThan(requests.findIndex(r => r.method === 'connect'));
    expect(requests.find(r => r.method === 'connect')?.params.address).toBe(second.address);
    expect(requests.find(r => r.method === 'selectOutput')?.params.address).toBe(second.address);
    expect(controller.state.connection).toBe('connected'); expect(controller.state.device?.address).toBe(second.address);
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ selectedAddress: second.address }));
    expect(await controller.execute({ type: 'volume', value: 53 })).toEqual({ ok: true });
    expect([...transport.nativeRequests].reverse().find(r => r.method === 'volume')?.params.address).toBe(second.address);
  } finally { controller.stop(); }
});
it('runs the periodic refresh in the background without busy state and queues user commands behind it', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport(); const controller = new Controller(transport, defaultPreferences, () => {});
  try {
    await controller.start(); const connecting = connect(controller); await vi.advanceTimersByTimeAsync(2500); await connecting;
    const states: (string | null)[] = []; controller.on('state', s => states.push(s.busy));
    transport.replyDelayMs = 200;
    await vi.advanceTimersByTimeAsync(57500 - 2500 + 100);
    expect(states.every(busy => busy === null)).toBe(true); expect(controller.state.busy).toBeNull();
    const first = controller.execute({ type: 'mode', value: 1 }); const second = controller.execute({ type: 'multipoint', value: false });
    await vi.advanceTimersByTimeAsync(20000);
    expect(await first).toEqual({ ok: true }); expect(await second).toEqual({ ok: true });
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('serializes commands instead of rejecting and coalesces queued commands of the same type', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport(); const controller = new Controller(transport, defaultPreferences, () => {});
  try {
    await controller.start(); await vi.advanceTimersByTimeAsync(0);
    const results = [10, 20, 30, 40].map(value => controller.execute({ type: 'volume', value }));
    await vi.advanceTimersByTimeAsync(2000);
    expect((await Promise.all(results)).map(r => r.ok)).toEqual([true, true, true, true]);
    expect(transport.nativeRequests.filter(r => r.method === 'volume').map(r => r.params.value)).toEqual([10, 40]);
    expect(controller.state.audio.volume).toBe(40);
    expect(controller.execute({ type: 'dismissError' })).resolves.toEqual({ ok: true });
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('merges queued preference changes for different keys instead of dropping one', async () => {
  vi.useFakeTimers(); const saved: unknown[] = []; const transport = new FakeTransport(); const controller = new Controller(transport, defaultPreferences, value => saved.push({ ...value }));
  try {
    await controller.start(); await vi.advanceTimersByTimeAsync(0);
    const first = controller.execute({ type: 'volume', value: 10 });
    const results = [controller.execute({ type: 'preferences', value: { appearance: 'dark' } }), controller.execute({ type: 'preferences', value: { showBatteryInTray: false } })];
    await vi.advanceTimersByTimeAsync(2000);
    expect((await Promise.all([first, ...results])).every(r => r.ok)).toBe(true);
    expect(controller.state.preferences.appearance).toBe('dark');
    expect(controller.state.preferences.showBatteryInTray).toBe(false);
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('keeps retrying every minute after the fast attempts while auto reconnect stays on, and stops when it is turned off', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport(); const request = transport.request.bind(transport);
  let attempts = 0;
  vi.spyOn(transport, 'request').mockImplementation((method, params) => method === 'connect' ? (attempts++, Promise.reject(new Error('not reachable'))) : request(method, params));
  const controller = new Controller(transport, { ...defaultPreferences, autoReconnect: true, selectedAddress: '00:00:00:00:00:45' }, () => {});
  try {
    await controller.start();
    await vi.advanceTimersByTimeAsync(3000 + 7000 + 15000 + 30000 + 500);
    const count = () => attempts;
    expect(count()).toBe(4);
    await vi.advanceTimersByTimeAsync(60000 * 3); expect(count()).toBe(7);
    expect(controller.state.logs.filter(l => l.message.includes('every minute'))).toHaveLength(1);
    await controller.execute({ type: 'preferences', value: { autoReconnect: false } });
    await vi.advanceTimersByTimeAsync(180000); expect(count()).toBe(7);
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('never auto-confirms an unidentified device on retry or auto-attach', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport(); const request = transport.request.bind(transport);
  vi.spyOn(transport, 'request').mockImplementation((method, params) => method === 'list' ? Promise.resolve([{ address: '00:00:00:00:00:45', name: 'Mystery', connected: true }]) : request(method, params));
  const controller = new Controller(transport, { ...defaultPreferences, autoReconnect: true, selectedAddress: '00:00:00:00:00:45' }, () => {});
  try {
    await controller.start(); await vi.advanceTimersByTimeAsync(120000);
    expect(transport.nativeRequests.some(r => r.method === 'connect')).toBe(false); expect(transport.writes).toHaveLength(0);
    expect((await controller.execute({ type: 'connect', address: '00:00:00:00:00:45', confirmedQc45: false })).ok).toBe(false);
    expect(transport.nativeRequests.some(r => r.method === 'connect')).toBe(false);
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('re-attaches controls after resume when headphones are still connected, even with auto reconnect off', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport(); transport.bluetoothConnected = true;
  const controller = new Controller(transport, { ...defaultPreferences, autoReconnect: false }, () => {});
  try {
    await controller.start(); await vi.advanceTimersByTimeAsync(2500);
    expect(controller.state.connection).toBe('connected');
    await controller.suspend(); expect(controller.state.connection).toBe('disconnected');
    controller.resume(); await vi.advanceTimersByTimeAsync(2500);
    expect(controller.state.connection).toBe('connected');
    expect(transport.nativeRequests.filter(r => r.method === 'connect').every(r => r.params.existingOnly === true)).toBe(true);
    expect(transport.nativeRequests.filter(r => r.method === 'connect')).toHaveLength(2);
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('blocks connecting while the computer Bluetooth is off, without a misleading timeout', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport(); transport.adapter = { present: true, poweredOn: false };
  const controller = new Controller(transport, { ...defaultPreferences, autoReconnect: true, selectedAddress: '00:00:00:00:00:45' }, () => {});
  try {
    await controller.start(); await vi.advanceTimersByTimeAsync(40000);
    expect(controller.state.bluetooth).toBe('off');
    expect(transport.nativeRequests.some(r => r.method === 'connect')).toBe(false);
    expect(await connect(controller)).toEqual({ ok: false, error: 'Bluetooth is turned off on this computer. Turn it on, then connect.' });
    expect(transport.nativeRequests.some(r => r.method === 'connect')).toBe(false);
    transport.adapter = { present: false, poweredOn: false }; transport.emit('adapter', transport.adapter);
    expect(controller.state.bluetooth).toBe('unavailable');
    expect((await connect(controller)).error).toBe('No Bluetooth adapter was found on this computer.');
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('treats a drop caused by turning Bluetooth off as expected, then re-attaches when it is back on', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport(); transport.bluetoothConnected = true; transport.adapter = { present: true, poweredOn: true };
  const controller = new Controller(transport, { ...defaultPreferences, autoReconnect: false }, () => {});
  try {
    await controller.start(); await vi.advanceTimersByTimeAsync(2500);
    expect(controller.state.bluetooth).toBe('on'); expect(controller.state.connection).toBe('connected');
    // The link usually drops just before the power notification arrives.
    transport.adapter = { present: true, poweredOn: false }; transport.bluetoothConnected = false;
    transport.emit('disconnected'); await vi.advanceTimersByTimeAsync(0);
    transport.emit('adapter', transport.adapter);
    expect(controller.state.bluetooth).toBe('off'); expect(controller.state.connection).toBe('disconnected');
    expect(controller.state.error).toBeNull();
    await vi.advanceTimersByTimeAsync(30000);
    expect(transport.nativeRequests.filter(r => r.method === 'connect')).toHaveLength(1);
    transport.adapter = { present: true, poweredOn: true }; transport.bluetoothConnected = true;
    transport.emit('adapter', transport.adapter); await vi.advanceTimersByTimeAsync(2500);
    expect(controller.state.bluetooth).toBe('on'); expect(controller.state.connection).toBe('connected');
    expect(transport.nativeRequests.filter(r => r.method === 'connect')).toHaveLength(2);
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('keeps working with a helper that cannot report Bluetooth power', async () => {
  const transport = new FakeTransport(); const controller = new Controller(transport, defaultPreferences, () => {});
  await controller.start(); expect(controller.state.bluetooth).toBe('unknown');
  expect(await connect(controller)).toEqual({ ok: true }); controller.stop();
});
it('opens the control channel only after the OS publishes the headphone audio, so A2DP setup is not disturbed', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport(); transport.audioReady = false;
  const controller = new Controller(transport, defaultPreferences, () => {});
  try {
    await controller.execute({ type: 'discover' });
    const connecting = connect(controller);
    await vi.advanceTimersByTimeAsync(2000);
    expect(transport.nativeRequests.some(r => r.method === 'connect')).toBe(false);
    expect(controller.state.connection).toBe('connecting');
    transport.audioReady = true; await vi.advanceTimersByTimeAsync(5000);
    expect(await connecting).toEqual({ ok: true });
    const methods = transport.nativeRequests.map(r => r.method);
    expect(methods.indexOf('reconnectAudio')).toBeLessThan(methods.indexOf('connect'));
    expect(methods.lastIndexOf('audioStatus', methods.indexOf('connect'))).toBeGreaterThan(methods.indexOf('reconnectAudio'));
    expect(controller.state.audio.available).toBe(true);
  } finally { controller.stop(); vi.useRealTimers(); }
});
it('still connects controls when headphone audio never appears', async () => {
  vi.useFakeTimers(); const transport = new FakeTransport(); transport.audioReady = false;
  const controller = new Controller(transport, defaultPreferences, () => {});
  try {
    await controller.execute({ type: 'discover' });
    const connecting = connect(controller); await vi.advanceTimersByTimeAsync(8000);
    expect(await connecting).toEqual({ ok: true }); expect(controller.state.connection).toBe('connected');
    expect(controller.state.logs.some(l => l.message.includes('not ready yet'))).toBe(true);
  } finally { controller.stop(); vi.useRealTimers(); }
});
