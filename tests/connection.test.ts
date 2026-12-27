import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionMachine, nextAttempt, transition, type AttemptContext, type ConnectionEvent, type Phase } from '../electron/connection';
import { Controller } from '../electron/controller';
import { defaultPreferences, emptySettings, type Headset, type Preferences } from '../src/shared/types';
import { FakeTransport } from './fake-transport';

const address = '00:00:00:00:00:45';
const qc45: Headset = { address, name: 'Bose QC45', productId: 0x4039, connected: true };
const context: AttemptContext = { automatic: true, radioReady: true, autoReconnect: false, savedAddress: address, device: qc45 };
const offline = (failures = 0, settling = false): Phase => ({ name: 'offline', failures, settling });
const held: Phase = { name: 'held', audioDown: false, linkDown: false };

describe('connection state machine', () => {
  it('always has a next attempt while controllable headphones are offline, whatever happened before', () => {
    const events: ConnectionEvent[] = [
      { type: 'open', automatic: true }, { type: 'open', automatic: false }, { type: 'opened' }, { type: 'ready' }, { type: 'failed' }, { type: 'lost' }, { type: 'close' },
      { type: 'audio', up: true, rose: true }, { type: 'audio', up: false, rose: false }, { type: 'link', up: true, rose: true }, { type: 'link', up: false, rose: false },
      { type: 'airpods', up: true }, { type: 'airpods', up: false }, { type: 'deviceChanged' }, { type: 'reset' }, { type: 'suspend' }, { type: 'resume' },
    ];
    // Fixed seed: the same 20,000 steps every run.
    let seed = 42; const random = (max: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * max); };
    const machine = new ConnectionMachine(), visited = new Set<string>();
    for (let step = 0; step < 20000; step++) {
      machine.dispatch(events[random(events.length)]); visited.add(machine.phase.name);
      const linked = nextAttempt(machine.phase, context);
      const away = nextAttempt(machine.phase, { ...context, autoReconnect: true, device: { ...qc45, connected: false } });
      if (machine.phase.name === 'offline') {
        expect(linked?.kind).toBe('attach'); expect(away?.kind).toBe('reconnect');
        for (const attempt of [linked!, away!]) { expect(attempt.delay).toBeGreaterThanOrEqual(0); expect(attempt.delay).toBeLessThanOrEqual(60000); }
      } else if (machine.phase.name === 'suspended') expect(linked?.kind).toBe('wake');
      else expect(linked).toBeNull();
    }
    expect([...visited].sort()).toEqual(['held', 'offline', 'online', 'opening', 'suspended']);
  });
  it('backs off after failures and starts over when the headphones reappear', () => {
    const delays = (autoReconnect: boolean, device: Headset) => [0, 1, 2, 3, 4, 5, 50].map(n => nextAttempt(offline(n), { ...context, autoReconnect, device })?.delay);
    expect(delays(false, qc45)).toEqual([0, 15000, 30000, 60000, 60000, 60000, 60000]);
    expect(delays(true, qc45)).toEqual([0, 3000, 7000, 15000, 30000, 60000, 60000]);
    expect(delays(true, { ...qc45, connected: false })).toEqual([3000, 7000, 15000, 30000, 60000, 60000, 60000]);
    expect(transition(offline(9), { type: 'link', up: true, rose: true })).toEqual(offline());
    expect(transition(offline(9), { type: 'link', up: true, rose: false })).toEqual(offline(9));
  });
  it('keeps backing off when headphones connect but never finish loading', () => {
    let phase = offline(3);
    for (const type of ['open', 'opened', 'failed'] as const) phase = transition(phase, type === 'open' ? { type, automatic: true } : { type });
    expect(phase).toEqual(offline(4));
    phase = transition(transition(transition(phase, { type: 'open', automatic: true }), { type: 'opened' }), { type: 'ready' });
    expect(transition(phase, { type: 'lost' })).toEqual(offline(0, true));
  });
  it('makes no automatic attempt when nothing should be connected', () => {
    for (const change of [{ automatic: false }, { radioReady: false }, { device: null }, { device: { ...qc45, connected: false } }, { device: { address, name: 'Mystery', connected: true }, autoReconnect: true }, { device: { ...qc45, connected: false }, autoReconnect: true, savedAddress: '00:00:00:00:00:46' }]) {
      expect(nextAttempt(offline(), { ...context, ...change })).toBeNull();
    }
  });
  it('stays idle after a manual disconnect until the headphones go away and come back', () => {
    expect(nextAttempt(held, { ...context, autoReconnect: true })).toBeNull();
    // Audio that lingers for a moment after disconnecting is not a new connection.
    expect(transition(held, { type: 'audio', up: true, rose: true })).toBe(held);
    const gone = transition(held, { type: 'audio', up: false, rose: false });
    expect(transition(gone, { type: 'link', up: true, rose: true })).toBe(gone);
    expect(transition(gone, { type: 'audio', up: true, rose: true })).toEqual(offline());
  });
  it('never leaves the stopped phase', () => {
    const machine = new ConnectionMachine(); machine.dispatch({ type: 'stop' });
    for (const event of [{ type: 'open', automatic: false }, { type: 'resume' }, { type: 'reset' }, { type: 'deviceChanged' }] as ConnectionEvent[]) expect(machine.dispatch(event)).toBe(false);
    expect(machine.status).toBe('disconnected');
  });
});

describe('connection recovery', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  function setup(preferences: Partial<Preferences> = {}, connected = true) {
    const transport = new FakeTransport(); transport.bluetoothConnected = connected;
    const request = transport.request.bind(transport);
    const intercept = vi.spyOn(transport, 'request');
    const controller = new Controller(transport, { ...defaultPreferences, selectedAddress: address, ...preferences }, () => {});
    const count = (method: string) => transport.nativeRequests.filter(r => r.method === method).length;
    return { transport, request, intercept, controller, count };
  }
  it.each([true, false])('attaches controls after one failed attempt (auto-reconnect %s)', async autoReconnect => {
    const { controller, intercept, request, count } = setup({ autoReconnect }); let failed = false;
    intercept.mockImplementation((method, params) => method === 'connect' && !failed ? (failed = true, Promise.reject(new Error('Busy'))) : request(method, params));
    try {
      await controller.start(); await vi.advanceTimersByTimeAsync(1000);
      expect(failed).toBe(true); expect(controller.state.connection).toBe('disconnected');
      await vi.advanceTimersByTimeAsync(20000);
      expect(controller.state.connection).toBe('connected'); expect(controller.state.settings.battery).toBe(78);
      expect(count('selectOutput') + count('reconnectAudio')).toBe(0);
    } finally { controller.stop(); }
  });
  it.each(['list', 'audioStatus', 'close', 'connect', 'write'])('recovers after every "%s" request fails for two minutes', async broken => {
    const { controller, intercept, request } = setup(); let failing = true;
    intercept.mockImplementation((method, params) => method === broken && failing ? Promise.reject(new Error('Helper error')) : request(method, params));
    try {
      const starting = controller.start(); await vi.advanceTimersByTimeAsync(120000); await starting;
      failing = false; await vi.advanceTimersByTimeAsync(90000);
      expect(controller.state.connection).toBe('connected'); expect(controller.state.settings.battery).toBe(78); expect(controller.state.busy).toBeNull();
    } finally { controller.stop(); }
  });
  it.each([true, false])('recovers when the link drops while settings are loading (auto-reconnect %s)', async autoReconnect => {
    const { controller, transport } = setup({ autoReconnect }); let dropped = false;
    transport.beforeReply = packet => { if (!dropped && packet[0] === 2 && packet[1] === 2) { dropped = true; transport.emit('disconnected'); } };
    try {
      await controller.start(); await vi.advanceTimersByTimeAsync(30000);
      expect(dropped).toBe(true); expect(controller.state.connection).toBe('connected'); expect(controller.state.settings.battery).toBe(78);
    } finally { controller.stop(); }
  });
  it('retries saved headphones after a manual attempt fails with auto-reconnect on', async () => {
    const { controller, intercept, request } = setup({ autoReconnect: true }, false); let reachable = false;
    intercept.mockImplementation((method, params) => method === 'connect' && !reachable ? Promise.reject(new Error('Not reachable')) : request(method, params));
    try {
      await controller.start();
      expect((await controller.execute({ type: 'connect', address, confirmedQc45: true })).ok).toBe(false);
      reachable = true; await vi.advanceTimersByTimeAsync(10000);
      expect(controller.state.connection).toBe('connected');
    } finally { controller.stop(); }
  });
  it('does not reattach after a manual disconnect until the headphones return', async () => {
    const { controller, transport, count } = setup({ autoReconnect: true });
    try {
      await controller.start(); await vi.advanceTimersByTimeAsync(2500); expect(controller.state.connection).toBe('connected');
      expect((await controller.execute({ type: 'disconnect' })).ok).toBe(true);
      // The OS keeps reporting audio for a few seconds, then the link closes.
      await vi.advanceTimersByTimeAsync(5000); transport.audioReady = false; transport.bluetoothConnected = false;
      await vi.advanceTimersByTimeAsync(300000);
      expect(controller.state.connection).toBe('disconnected'); expect(count('connect')).toBe(1);
      transport.audioReady = true; transport.bluetoothConnected = true; await vi.advanceTimersByTimeAsync(20000);
      expect(controller.state.connection).toBe('connected'); expect(count('connect')).toBe(2);
    } finally { controller.stop(); }
  });
  it('abandons an attempt interrupted by sleep, then reconnects after waking', async () => {
    const { controller, transport, count } = setup(); transport.audioReady = false;
    try {
      await controller.start(); await vi.advanceTimersByTimeAsync(1000); expect(controller.state.connection).toBe('connecting');
      await controller.suspend(); transport.audioReady = true; await vi.advanceTimersByTimeAsync(20000);
      expect(controller.state.connection).toBe('disconnected'); expect(controller.state.error).toBeNull(); expect(count('connect')).toBe(0);
      controller.resume(); await vi.advanceTimersByTimeAsync(5000);
      expect(controller.state.connection).toBe('connected');
    } finally { controller.stop(); }
  });
  it('recovers from sleep even when the wake notification never arrives', async () => {
    const { controller } = setup();
    try {
      await controller.start(); await vi.advanceTimersByTimeAsync(2500); await controller.suspend();
      await vi.advanceTimersByTimeAsync(65000); expect(controller.state.connection).toBe('connected');
    } finally { controller.stop(); }
  });
  it('keeps the current session when another connection request is refused', async () => {
    const { controller } = setup();
    try {
      await controller.start(); await vi.advanceTimersByTimeAsync(2500);
      expect((await controller.execute({ type: 'connect', address: '00:00:00:00:00:99', confirmedQc45: true })).ok).toBe(false);
      expect(controller.state.connection).toBe('connected'); expect(controller.state.settings.battery).toBe(78);
    } finally { controller.stop(); }
  });
  it('does not take AirPods audio back from another device', async () => {
    const transport = new FakeTransport(), request = transport.request.bind(transport); let connected = true;
    vi.spyOn(transport, 'request').mockImplementation((method, params) => method === 'list' ? Promise.resolve([{ address, name: 'AirPods', vendorId: 0x004c, productId: 0x2024, connected }]) : request(method, params));
    const controller = new Controller(transport, { ...defaultPreferences, autoReconnect: true, selectedAddress: address }, () => {}, 'darwin', { read: async () => emptySettings() });
    try {
      await controller.start(); await vi.advanceTimersByTimeAsync(2500); expect(controller.state.connection).toBe('connected');
      transport.audioReady = false; connected = false; await vi.advanceTimersByTimeAsync(30000);
      connected = true; await vi.advanceTimersByTimeAsync(120000);
      expect(controller.state.connection).toBe('disconnected');
      expect(transport.nativeRequests.some(r => ['reconnectAudio', 'selectOutput'].includes(r.method))).toBe(false);
      transport.audioReady = true; await vi.advanceTimersByTimeAsync(2500); expect(controller.state.connection).toBe('connected');
    } finally { controller.stop(); }
  });
});
