import { EventEmitter } from 'node:events';
import { Qc45, type Transport } from './bmap';
import { SonyHeadset } from './sony';
import { ListeningMode, defaultPreferences, emptyAudio, emptySettings, type AppState, type Command, type Headset, type Preferences } from '../src/shared/types';
import { modelForDevice, supportedDevice } from '../src/shared/models';
import { AirPodsMonitor } from './airpods';
import { ConnectionMachine, nextAttempt, type Attempt, type ConnectionEvent } from './connection';
import { APP_VERSION } from '../src/shared/version';

// Commands with the same key are "latest value wins" and may replace a queued one.
// Source changes act on specific devices and are never merged; null means never coalesce.
function coalesceKey(command: Command): string | null {
  if (['sourceConnect', 'sourceDisconnect', 'sourceReplace'].includes(command.type)) return null;
  if (command.type === 'sonySwitch') return `sonySwitch:${command.setting}`;
  return command.type;
}

export class Controller extends EventEmitter {
  state: AppState;
  private headset: Qc45 | SonyHeadset;
  private bose: Qc45;
  private sony: SonyHeadset;
  private pollTimer?: NodeJS.Timeout;
  private modePollTimer?: NodeJS.Timeout;
  private audioPollTimer?: NodeJS.Timeout;
  private audioSync: Promise<void> | null = null;
  private modeSync: Promise<void> | null = null;
  private sourceSync: Promise<void> | null = null;
  private sourceTimer?: NodeJS.Timeout;
  // `state.connection` mirrors this machine and is only written by `dispatch`.
  private machine = new ConnectionMachine();
  private planned: { key: string; timer: NodeJS.Timeout } | null = null;
  private automatic = false;
  private devicePollTimer?: NodeJS.Timeout;
  private deviceSync: Promise<void> | null = null;
  private controlError: string | null = null;
  private audioFailure: string | null = null;
  private refreshSync: Promise<void> | null = null;
  private queue: { command: Command; automatic: boolean; promise: Promise<{ ok: boolean; error?: string }>; resolve: (value: { ok: boolean; error?: string }) => void }[] = [];
  private draining = false;
  private slowRetryLogged = false;
  constructor(private native: Transport, preferences: Preferences, private save: (preferences: Preferences) => void, platform = process.platform, private airPods: Pick<AirPodsMonitor, 'read'> = new AirPodsMonitor(platform)) {
    super();
    this.state = {
      platform, version: APP_VERSION, demo: false, devices: [], device: null, connection: 'disconnected', bluetooth: 'unknown', busy: null,
      settings: emptySettings(), audio: emptyAudio(), preferences: { ...defaultPreferences, ...preferences },
      error: null, notice: null, logs: [], lastUpdated: null,
    };
    this.bose = new Qc45(native); this.sony = new SonyHeadset(native); this.headset = this.bose;
    for (const headset of [this.bose, this.sony]) {
    headset.on('diagnostic', (message: string) => { if (headset === this.headset) this.log(message); });
    headset.on('mode', (mode: number | null) => {
      if (headset !== this.headset || this.state.connection !== 'connected' || this.state.settings.mode === mode) return;
      this.state.settings.mode = mode;
      this.state.lastUpdated = new Date().toISOString();
      this.publish();
    });
    headset.on('sourcesChanged', () => { if (headset === this.headset) this.syncSources(); });
    headset.on('lost', (error: Error) => {
      // AirPods do not use a control channel, so losing one says nothing about them.
      if (headset !== this.headset || modelForDevice(this.state.device).family === 'airpods') return;
      if (this.dispatch({ type: 'lost' })) {
        this.state.settings = emptySettings();
        // Turning off the computer's Bluetooth drops the link: that is expected, not an error.
        if (!this.radioReady) this.log('Headphone controls disconnected because Bluetooth is off.');
        else {
          this.state.error = error.message; this.controlError = error.message; this.log(error.message, 'error');
          // The link can drop just before the power-off notification arrives. Re-check the
          // radio and the link, so the next attempt is based on current information.
          this.syncDevices();
        }
      }
      this.publish();
    });
    }
    this.sony.on('settings', (settings: Partial<AppState['settings']>) => {
      if (this.headset !== this.sony || this.state.connection !== 'connected' || this.state.busy) return;
      this.state.settings = { ...this.state.settings, ...settings }; this.state.lastUpdated = new Date().toISOString(); this.publish();
    });
    native.on('diagnostic', (message: string) => this.log(message, 'error'));
    native.on('adapter', (info: unknown) => this.setAdapter(info));
  }
  private get stopped() { return this.machine.phase.name === 'stopped'; }
  private get suspended() { return this.machine.phase.name === 'suspended'; }
  private dispatch(event: ConnectionEvent) {
    const changed = this.machine.dispatch(event);
    this.state.connection = this.machine.status;
    this.reconcile();
    return changed;
  }
  // Keeps the one retry timer in line with what the state machine wants right now.
  // Safe to call at any time; an unchanged plan keeps its running timer.
  private reconcile() {
    const { devices, device, preferences } = this.state;
    const address = device?.address ?? preferences.selectedAddress;
    const next = nextAttempt(this.machine.phase, {
      automatic: this.automatic, radioReady: this.radioReady, autoReconnect: preferences.autoReconnect,
      savedAddress: preferences.selectedAddress, device: devices.find(d => d.address === address) ?? null,
    });
    const key = next && `${next.kind} ${next.address} ${next.delay}`;
    if (key === (this.planned?.key ?? null)) return;
    if (this.planned) clearTimeout(this.planned.timer);
    this.planned = next && key ? { key, timer: setTimeout(() => { this.planned = null; void this.attempt(next); }, next.delay) } : null;
    if (!next?.slow) { if (next) this.slowRetryLogged = false; }
    else if (!this.slowRetryLogged) { this.slowRetryLogged = true; this.log('Could not reconnect yet. Still trying every minute.'); }
  }
  private async attempt({ kind, address }: Attempt) {
    if (kind === 'wake') { this.resume(); return; }
    // A user command is running. `drain` plans again as soon as it finishes.
    if (!this.idle || !address) return;
    const before = this.machine.phase;
    const result = await this.execute({ type: 'connect', address, confirmedQc45: true, ...(kind === 'attach' ? { existingOnly: true } : {}) }, true);
    // Refused before the attempt even started: still count it, so the next one backs off.
    if (!result.ok && this.machine.phase === before) this.dispatch({ type: 'failed' });
  }
  // False only when the radio is known to be off or missing; an unknown state never blocks.
  private get radioReady() { return this.state.bluetooth !== 'off' && this.state.bluetooth !== 'unavailable'; }
  private radioError() { return this.state.bluetooth === 'unavailable' ? 'No Bluetooth adapter was found on this computer.' : 'Bluetooth is turned off on this computer. Turn it on, then connect.'; }
  private async syncAdapter() {
    if (this.stopped) return;
    try { this.setAdapter(await this.native.request('adapter')); }
    catch { /* An older or unavailable helper leaves the state as it is. */ }
  }
  private setAdapter(info: unknown) {
    if (this.stopped || !info || typeof info !== 'object' || typeof (info as { poweredOn?: unknown }).poweredOn !== 'boolean') return;
    const { present, poweredOn } = info as { present?: boolean; poweredOn: boolean };
    const next = present === false ? 'unavailable' : poweredOn ? 'on' : 'off';
    const previous = this.state.bluetooth;
    if (next === previous) return;
    this.state.bluetooth = next;
    if (next !== 'on') {
      // A drop caused by the radio turning off is not a headphone error.
      if (this.state.error && this.state.error === this.controlError) { this.state.error = null; this.controlError = null; }
      this.state.devices = this.state.devices.map(device => ({ ...device, connected: false }));
      this.log(next === 'off' ? 'Bluetooth was turned off on this computer.' : 'No Bluetooth adapter is available on this computer.');
    } else if (previous !== 'unknown') {
      // Back on: adopt existing links again and resume reconnecting.
      this.log('Bluetooth was turned on.');
      this.dispatch({ type: 'reset' });
      this.syncDevices(); this.syncAudio();
    }
    this.reconcile();
    this.publish();
  }
  snapshot(): AppState { return structuredClone(this.state); }
  private publish() { this.emit('state', this.snapshot()); }
  log(message: string, level: 'info' | 'error' = 'info') {
    this.state.logs = [{ time: new Date().toISOString(), message: message.slice(0, 1000), level }, ...this.state.logs].slice(0, 35);
  }
  async start() {
    await this.execute({ type: 'discover' });
    if (this.stopped) return;
    this.automatic = true;
    clearInterval(this.pollTimer); clearInterval(this.modePollTimer); clearInterval(this.audioPollTimer); clearInterval(this.devicePollTimer); clearInterval(this.sourceTimer);
    this.syncAudio(); this.reconcile();
    this.sourceTimer = setInterval(() => this.syncSources(), 30000);
    this.devicePollTimer = setInterval(() => this.syncDevices(), 10000);
    this.audioPollTimer = setInterval(() => this.syncAudio(), 2000);
    this.pollTimer = setInterval(() => this.syncRefresh(), 60000);
    // Both headsets push mode changes. Some QC45 firmware skips pushes on certain
    // connections, so Bose keeps a slow CurrentMode-only fallback (no UI spinner).
    this.modePollTimer = setInterval(() => { if (this.headset === this.bose) this.syncMode(); }, 15000);
  }
  private get idle() { return !this.state.busy && !this.queue.length && !this.draining; }
  private syncRefresh() {
    if (!this.idle || this.refreshSync || this.modeSync || this.sourceSync || this.state.connection !== 'connected') return;
    const generation = this.machine.epoch;
    const task = this.refresh(generation).then(() => { if (generation === this.machine.epoch) this.publish(); }).catch((error: Error) => {
      if (this.state.connection === 'connected') this.log(`Background refresh: ${error.message}`);
    });
    this.refreshSync = task;
    void task.finally(() => { if (this.refreshSync === task) this.refreshSync = null; });
  }
  private syncMode() {
    if (!this.idle || this.refreshSync || this.modeSync || this.sourceSync || this.state.connection !== 'connected' || !['bose', 'sony'].includes(modelForDevice(this.state.device).family)) return;
    const task = this.headset.readMode().then(() => {}).catch((error: Error) => {
      if (this.state.connection === 'connected') this.log(`Mode sync: ${error.message}`);
    });
    this.modeSync = task;
    void task.finally(() => { if (this.modeSync === task) this.modeSync = null; });
  }
  private syncSources() {
    if (!this.idle || this.refreshSync || this.modeSync || this.sourceSync || this.state.connection !== 'connected' || this.state.settings.multipoint !== true || !['bose', 'sony'].includes(modelForDevice(this.state.device).family) || (this.headset === this.sony && !this.state.settings.sony?.sourceManagement)) return;
    const generation = this.machine.epoch;
    const task = this.headset.readConnectedDevices().catch(() => null).then(devices => {
      if (this.stopped || generation !== this.machine.epoch || this.state.connection !== 'connected') return;
      if (JSON.stringify(devices) !== JSON.stringify(this.state.settings.connectedDevices)) {
        this.state.settings.connectedDevices = devices; this.state.lastUpdated = new Date().toISOString(); this.publish();
      }
    });
    this.sourceSync = task;
    void task.finally(() => { if (this.sourceSync === task) this.sourceSync = null; });
  }
  private syncDevices() {
    // Cheap fallback in case a power-change notification was missed.
    void this.syncAdapter();
    if (this.stopped || this.suspended || !this.idle || this.deviceSync) return;
    const generation = this.machine.epoch;
    const task = (async () => {
      const devices = (await this.native.request('list') as Headset[]).filter(d => d && typeof d.address === 'string' && typeof d.name === 'string');
      if (this.stopped || !this.idle || generation !== this.machine.epoch) return;
      let selected = devices.find(d => d.address === this.state.device?.address) ?? this.state.device;
      // Follow a newly active system output only when no Bose control session is
      // in use. Observing OS connections must never reroute audio or open BMAP.
      if (this.state.connection !== 'connected' || modelForDevice(selected).family === 'airpods') {
        for (const device of devices.filter(d => d.connected && supportedDevice(d))) {
          const audio = await this.native.request('audioStatus', { address: device.address, name: device.name }).catch(() => null);
          if (this.stopped || !this.idle || generation !== this.machine.epoch) return;
          if (audio?.available && audio.isDefault) { selected = device; break; }
        }
      }
      if (!selected) selected = devices.find(d => d.connected && supportedDevice(d)) ?? devices.find(d => d.address === this.state.preferences.selectedAddress) ?? null;
      const changed = JSON.stringify(devices) !== JSON.stringify(this.state.devices);
      const wasLinked = this.state.devices.some(d => d.address === selected?.address && d.connected);
      this.state.devices = devices;
      if (selected && selected.address !== this.state.device?.address) {
        this.state.device = selected; this.state.settings = emptySettings(); this.state.audio = emptyAudio(); this.state.error = null;
        this.dispatch({ type: 'deviceChanged' }); this.publish(); this.syncAudio();
      } else {
        if (changed) { this.state.device = selected; this.publish(); }
        const up = selected?.connected === true;
        // AirPods can be linked while another device has their audio. Only audio counts for them.
        if (modelForDevice(selected).family === 'airpods') this.reconcile();
        else this.dispatch({ type: 'link', up, rose: up && !wasLinked });
      }
    })().catch(error => { if (!this.stopped) this.log(`Device discovery: ${(error as Error).message}`); });
    this.deviceSync = task;
    void task.finally(() => { if (this.deviceSync === task) this.deviceSync = null; });
  }
  private syncAudio() {
    if (this.stopped || this.suspended || !this.idle || this.audioSync || !this.state.device || this.state.connection === 'connecting') return;
    const device = this.state.device, generation = this.machine.epoch;
    const task = this.native.request('audioStatus', { address: device.address, name: device.name }).then(async value => {
      if (this.stopped || generation !== this.machine.epoch || this.state.device?.address !== device.address) return;
      this.audioFailure = null;
      const wasAvailable = this.state.audio.available;
      let changed = (['available', 'isDefault', 'name', 'volume', 'volumeWritable', 'muted'] as const).some(key => this.state.audio[key] !== value[key]);
      this.state.audio = value;
      if (value.available && this.state.error === this.controlError && this.controlError) { this.state.error = null; changed = true; }
      if (modelForDevice(device).family === 'airpods') {
        const connection = value.available ? 'connected' : 'disconnected';
        if (this.state.connection !== connection) {
          this.dispatch({ type: 'airpods', up: value.available }); changed = true;
          this.state.settings = value.available ? await this.airPods.read(device.address).catch(() => emptySettings()) : emptySettings();
          if (this.stopped || generation !== this.machine.epoch) return;
        }
      } else this.dispatch({ type: 'audio', up: value.available, rose: value.available && !wasAvailable });
      if (changed) { this.state.lastUpdated = new Date().toISOString(); this.publish(); }
    }).catch(error => {
      if (this.stopped || generation !== this.machine.epoch) return;
      const message = (error as Error).message;
      if (message !== this.audioFailure) { this.log(`Audio status unavailable: ${message}`); this.audioFailure = message; }
      if (this.state.audio.available || this.state.audio.volume !== null) {
        this.state.audio = emptyAudio();
        if (modelForDevice(this.state.device).family === 'airpods') { this.dispatch({ type: 'airpods', up: false }); this.state.settings = emptySettings(); }
        this.publish();
      }
    });
    this.audioSync = task;
    void task.finally(() => { if (this.audioSync === task) this.audioSync = null; });
  }
  private async volume(value: number) {
    if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error('Volume must be between 0 and 100.');
    const device = this.state.device;
    if (!device || !this.state.audio.available || !this.state.audio.volumeWritable) throw new Error('Connect the headphone audio output to change volume.');
    const generation = this.machine.epoch;
    const result = await this.native.request('volume', { address: device.address, name: device.name, value });
    if (this.stopped || generation !== this.machine.epoch) throw new Error('The headphone connection changed.');
    this.state.audio = result;
    for (let attempt = 0; attempt < 4; attempt++) {
      const audio = await this.native.request('audioStatus', { address: device.address, name: device.name });
      if (this.stopped || generation !== this.machine.epoch) throw new Error('The headphone connection changed.');
      this.state.audio = audio;
      const actual = this.state.audio.volume;
      if (this.state.audio.available && actual !== null && Math.abs(actual - value) <= 2 && (value === 0 || this.state.audio.muted !== true)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('The headphones did not confirm that volume. The current reading is shown.');
  }
  // User commands run one at a time. A command still waiting in the queue is
  // replaced by a newer one of the same type (slider spam coalesces to the latest).
  execute(command: Command, automatic = false): Promise<{ ok: boolean; error?: string }> {
    if (command.type === 'dismissError') { this.state.error = null; this.publish(); return Promise.resolve({ ok: true }); }
    const key = coalesceKey(command);
    const queued = key === null ? undefined : this.queue.find(item => coalesceKey(item.command) === key);
    if (queued) {
      // Preference changes touch different keys: merge them instead of dropping the earlier one.
      queued.automatic &&= automatic;
      queued.command = command.type === 'preferences' && queued.command.type === 'preferences' ? { type: 'preferences', value: { ...queued.command.value, ...command.value } } : command;
      return queued.promise;
    }
    if (this.queue.length >= 8) return Promise.resolve({ ok: false, error: 'Too many changes are waiting. Please try again in a moment.' });
    let resolve!: (value: { ok: boolean; error?: string }) => void;
    const promise = new Promise<{ ok: boolean; error?: string }>(r => { resolve = r; });
    this.queue.push({ command, automatic, promise, resolve });
    void this.drain();
    return promise;
  }
  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      for (let item = this.queue[0]; item; item = this.queue[0]) {
        this.queue.shift();
        try { item.resolve(await this.run(item.command, item.automatic)); } catch (error) { item.resolve({ ok: false, error: (error as Error).message }); }
      }
    } finally { this.draining = false; this.reconcile(); }
  }
  private async run(command: Command, automatic: boolean): Promise<{ ok: boolean; error?: string }> {
    const busy: Record<string, string> = { discover: 'Looking for your headphones…', connect: 'Connecting to your headphones…', disconnect: 'Disconnecting…', refresh: 'Checking your headphones…', mode: 'Changing listening mode…', eq: 'Applying equalizer…', multipoint: 'Changing multipoint…', sidetone: 'Changing self voice…', volume: 'Changing headphone volume…', preferences: 'Saving preferences…', selectOutput: 'Selecting headphone output…', sources: 'Reading paired sources…', sourceConnect: 'Connecting the selected source…', sourceDisconnect: 'Disconnecting the selected source…', sourceReplace: 'Replacing the selected connection…' };
    this.state.busy = busy[command.type] ?? 'Working…'; this.state.error = null; this.state.notice = null; this.publish();
    try {
      // Reserve the user action first, then let an in-flight background GET finish.
      // This keeps one BMAP request active at a time without flashing a spinner
      // or rejecting clicks during routine mode synchronization.
      await Promise.all([this.modeSync, this.audioSync, this.sourceSync, this.refreshSync]);
      if (this.stopped) throw new Error('MomoBose is closing.');
      if (['sources', 'sourceConnect', 'sourceDisconnect', 'sourceReplace'].includes(command.type) && (!['bose', 'sony'].includes(modelForDevice(this.state.device).family) || this.state.connection !== 'connected')) throw new Error('Connect headphone controls to manage paired sources.');
      if (['mode', 'eq', 'multipoint', 'sidetone'].includes(command.type) && !['bose', 'sony'].includes(modelForDevice(this.state.device).family)) throw new Error('Use the AirPods controls in system settings for this feature.');
      if (['sonyEq', 'sonyAmbient', 'sonySwitch'].includes(command.type) && (this.headset !== this.sony || this.state.connection !== 'connected')) throw new Error('Connect Sony headphone controls first.');
      switch (command.type) {
        case 'discover': await this.discover(); break;
        case 'connect': await this.connect(command.address, command.confirmedQc45, command.existingOnly, automatic); break;
        case 'disconnect': {
          this.dispatch({ type: 'close' });
          try {
            await this.headset.close();
            if (this.state.device) await this.native.request('disconnect', { address: this.state.device.address, name: this.state.device.name });
          } finally { this.state.settings = emptySettings(); this.state.audio = emptyAudio(); }
          this.log('Disconnected from this computer.'); break;
        }
        case 'refresh': await this.refresh(); break;
        case 'sources': case 'sourceConnect': case 'sourceDisconnect': case 'sourceReplace': {
          const sources = command.type === 'sources' ? await this.headset.listSources() : command.type === 'sourceConnect' ? await this.headset.connectSource(command.address) : command.type === 'sourceDisconnect' ? await this.headset.disconnectSource(command.address) : await this.headset.replaceSource(command.oldAddress, command.address);
          this.state.settings.pairedSources = sources;
          this.state.settings.connectedDevices = sources.filter(source => source.connected).map(({ address, name, isLocalDevice }) => ({ address, name, isLocalDevice }));
          if (command.type !== 'sources') this.state.notice = 'Connections updated. To switch playback, pause audio on one device and play on the other.';
          break;
        }
        case 'selectOutput': {
          if (!this.state.device || !this.state.audio.available) throw new Error('Connect your headphone audio first.');
          const device = this.state.device;
          await this.native.request('selectOutput', { address: device.address, name: device.name });
          this.state.audio = await this.native.request('audioStatus', { address: device.address, name: device.name });
          if (!this.state.audio.available || !this.state.audio.isDefault) throw new Error('The output change was not confirmed. Choose your headphones in Sound settings.');
          break;
        }
        case 'volume': await this.volume(command.value); break;
        case 'mode': await this.headset.mode(command.value); await this.refresh(); this.log(`Listening mode changed to ${command.value === ListeningMode.Off ? 'Off' : command.value === ListeningMode.Quiet ? this.headset === this.sony ? 'Noise cancelling' : 'Quiet' : this.headset === this.sony ? 'Ambient sound' : 'Aware'}.`); break;
        case 'eq': await this.headset.eq(command.value); await this.refresh(); this.log('Equalizer applied and verified.'); break;
        case 'multipoint': await this.headset.multipoint(command.value); await this.refresh(); this.log(`Multipoint ${command.value ? 'enabled' : 'disabled'} and verified.`); break;
        case 'sidetone': await this.headset.sidetone(command.value); await this.refresh(); this.log('Self voice changed and verified.'); break;
        case 'sonyEq': await this.sony.equalizer(command.values, command.preset); await this.refresh(); this.log('Sony equalizer applied and verified.'); break;
        case 'sonyAmbient': await this.sony.ambient(command.level, command.focusOnVoice); await this.refresh(); break;
        case 'sonySwitch': await this.sony.switch(command.setting, command.value); await this.refresh(); break;
        case 'preferences': {
          const wasReconnecting = this.state.preferences.autoReconnect;
          if (command.value.appearance !== undefined) {
            if (!['system', 'light', 'dark'].includes(command.value.appearance)) throw new Error('Choose System, Light, or Dark.');
            this.state.preferences.appearance = command.value.appearance;
          }
          for (const key of ['autoReconnect', 'launchAtLogin', 'showBatteryInTray'] as const) {
            if (typeof command.value[key] === 'boolean') this.state.preferences[key] = command.value[key]!;
          }
          this.save(this.state.preferences);
          // Turning auto-reconnect on starts over, even after a manual disconnect.
          if (this.state.preferences.autoReconnect && !wasReconnecting) this.dispatch({ type: 'reset' });
          break;
        }
        default: throw new Error('Unknown command.');
      }
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'This action could not be completed.';
      if (command.type === 'connect') {
        // Going to sleep or quitting interrupts an attempt: that is not a headphone error.
        if (this.stopped || this.suspended) return { ok: false, error: message };
        this.controlError = message;
      }
      this.state.error = message; this.log(message, 'error');
      // A failed multi-band write can apply partially. Do not keep stale controls on screen.
      if (['mode', 'eq', 'multipoint', 'sidetone', 'sonyEq', 'sonyAmbient', 'sonySwitch'].includes(command.type) && this.state.connection === 'connected') {
        try { await this.refresh(); } catch { /* lost connection handler clears values */ }
      }
      if (['sources', 'sourceConnect', 'sourceDisconnect', 'sourceReplace'].includes(command.type)) {
        this.state.settings.pairedSources = null; this.state.settings.connectedDevices = null;
        if (this.state.connection === 'connected' && ['bose', 'sony'].includes(modelForDevice(this.state.device).family)) {
          try {
            const sources = await this.headset.listSources();
            this.state.settings.pairedSources = sources; this.state.settings.connectedDevices = sources.filter(source => source.connected);
          } catch { /* Unknown outcomes remain unavailable, never the old snapshot. */ }
        }
      }
      if (command.type === 'volume' && this.state.device && !this.stopped) {
        try { this.state.audio = await this.native.request('audioStatus', { address: this.state.device.address, name: this.state.device.name }); } catch { this.state.audio = emptyAudio(); }
      }
      return { ok: false, error: message };
    } finally { this.state.busy = null; this.publish(); }
  }
  private async discover() {
    await this.syncAdapter();
    const devices = await this.native.request('list') as Headset[];
    if (!Array.isArray(devices)) throw new Error('Could not read paired Bluetooth devices.');
    this.state.devices = devices.filter(d => d && typeof d.name === 'string' && typeof d.address === 'string')
      .sort((a, b) => Number(supportedDevice(b)) - Number(supportedDevice(a)));
    const selected = this.state.devices.find(d => d.address === this.state.preferences.selectedAddress);
    if (this.state.connection === 'disconnected') {
      const connected = this.state.devices.filter(d => d.connected && supportedDevice(d));
      const outputs = await Promise.all(connected.map(device => this.native.request('audioStatus', { address: device.address, name: device.name }).catch(() => null)));
      if (this.stopped) return;
      // Adopt the output macOS is already using before considering a saved pair.
      // This observes the existing connection without selecting an output or
      // reconnecting a different headset.
      const active = connected.find((_, index) => outputs[index]?.available && outputs[index].isDefault);
      const device = active ?? connected.find(d => d.address === selected?.address) ?? connected[0] ?? selected ?? this.state.devices.find(supportedDevice) ?? null;
      if (device?.address !== this.state.device?.address) {
        this.state.settings = emptySettings();
        this.state.audio = emptyAudio();
        this.state.device = device;
        this.dispatch({ type: 'deviceChanged' });
      }
      this.state.device = device;
      const audio = device ? outputs[connected.indexOf(device)] : null;
      if (audio) this.state.audio = audio;
    }
    this.log(this.state.devices.length ? 'Paired headphones found. Choose a pair to connect.' : 'No paired headphones found. Pair your headphones in Bluetooth settings.');
  }
  private async connect(address: string, confirmedQc45: boolean, existingOnly = false, automatic = false) {
    if (!/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(address)) throw new Error('Select a valid paired headset.');
    const selected = this.state.devices.find(d => d.address === address);
    if (!selected) throw new Error('Headphones are no longer in the paired device list. Refresh the list.');
    if (!this.radioReady) throw new Error(this.radioError());
    const family = modelForDevice(selected).family;
    if (family === 'unknown' && selected.productId) throw new Error('Choose a supported AirPods, Bose QC45, Sony WH-1000XM4, or WH-1000XM5.');
    if (family === 'unknown' && !selected.productId && !confirmedQc45) throw new Error('Confirm that the selected headphones are your QC45.');
    if (existingOnly && (!selected.connected || !['bose', 'sony'].includes(family))) throw new Error('The existing headphone connection is no longer available.');
    this.dispatch({ type: 'open', automatic });
    const epoch = this.machine.epoch;
    try { await this.open(selected, confirmedQc45, existingOnly, epoch); }
    catch (error) {
      this.dispatch({ type: 'failed' });
      this.state.settings = emptySettings();
      await this.headset.close().catch(() => {});
      this.state.audio = await this.native.request('audioStatus', { address, name: selected.name }).catch(() => emptyAudio());
      throw error;
    }
  }
  // Sleep, quitting, or a dropped link makes an attempt obsolete. Checked after every wait
  // so an abandoned attempt never opens a channel or reports itself as connected.
  private assertCurrent(epoch: number) {
    if (this.stopped) throw new Error('MomoBose is closing.');
    if (epoch !== this.machine.epoch) throw new Error(this.controlError ?? 'The headphones disconnected while connecting.');
  }
  private async open(selected: Headset, confirmedQc45: boolean, existingOnly: boolean, epoch: number) {
    const { address } = selected, { family } = modelForDevice(selected);
    this.controlError = null;
    await this.headset.close().catch(() => {});
    this.assertCurrent(epoch);
    this.headset = family === 'sony' ? this.sony : this.bose;
    this.state.device = selected; this.state.settings = emptySettings(); if (!existingOnly) this.state.audio = emptyAudio(); this.publish();
    if (family === 'airpods') {
      await this.native.request('reconnectAudio', { address, name: selected.name });
      for (let attempt = 0; attempt < 12; attempt++) {
        this.state.audio = await this.native.request('audioStatus', { address, name: selected.name });
        this.assertCurrent(epoch);
        if (this.state.audio.available) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (!this.state.audio.available) throw new Error('AirPods audio is not ready. Take them out of the case, then connect again.');
      this.dispatch({ type: 'opened' }); this.state.device.connected = true;
      this.state.preferences.selectedAddress = address; this.save(this.state.preferences);
      await this.refresh();
      this.assertCurrent(epoch); this.dispatch({ type: 'ready' });
      try { this.state.audio = await this.native.request('selectOutput', { address, name: selected.name }); }
      catch (e) { this.state.notice = 'AirPods are connected. Choose them as your output in Sound settings.'; this.log((e as Error).message); }
      this.log('AirPods connected.');
      return;
    }
    // Bring the Bluetooth link up through the OS first, so it sets up the audio profiles.
    if (!existingOnly) {
      try { await this.native.request('reconnectAudio', { address, name: selected.name }); }
      catch (e) { this.log(`Audio reconnect: ${(e as Error).message}`); }
    }
    // Opening the control channel while the OS is still negotiating A2DP makes the QC45
    // ignore the audio setup: the link stays up with no sound output. Let audio settle first.
    await this.waitForAudio(address, selected.name, epoch);
    if (this.headset === this.sony) await this.sony.connect(address, confirmedQc45, existingOnly, modelForDevice(selected).id);
    else await this.bose.connect(address, confirmedQc45, existingOnly);
    this.assertCurrent(epoch);
    // The channel can close in the instant between its last reply and this line.
    if (!this.headset.isOpen) throw new Error('The headphones disconnected while connecting.');
    this.dispatch({ type: 'opened' }); this.state.device.connected = true;
    this.state.preferences.selectedAddress = address; this.save(this.state.preferences);
    await this.refresh();
    this.assertCurrent(epoch); this.dispatch({ type: 'ready' });
    if (this.state.audio.available && !existingOnly) {
      try { this.state.audio = await this.native.request('selectOutput', { address, name: selected.name }); }
      catch (e) { this.log((e as Error).message); }
    }
    this.log(`${family === 'sony' ? modelForDevice(selected).shortName : 'QC45'} settings connected.`);
    if (!this.state.audio.available) this.state.notice = 'Settings are connected. Audio is not ready yet; check Sound settings or wait a moment and refresh.';
    else if (!this.state.audio.isDefault) this.state.notice = 'Headphones are connected. Choose them as the output in Sound settings.';
  }
  /** How long a fresh link may take to publish its audio output before controls attach anyway. */
  audioSettleMs = 6000;
  private async waitForAudio(address: string, name: string, epoch: number) {
    const deadline = Date.now() + this.audioSettleMs;
    for (;;) {
      const audio = await this.native.request('audioStatus', { address, name }).catch(() => null);
      this.assertCurrent(epoch);
      if (audio?.available) { this.state.audio = audio; return; }
      if (Date.now() >= deadline) { this.log('Headphone audio is not ready yet; connecting controls anyway.'); return; }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }
  private async refresh(generation?: number) {
    if (modelForDevice(this.state.device).family === 'airpods' && this.state.device) {
      const device = this.state.device;
      this.state.audio = await this.native.request('audioStatus', { address: device.address, name: device.name });
      this.state.settings = this.state.audio.available ? await this.airPods.read(device.address).catch(() => emptySettings()) : emptySettings();
      this.dispatch({ type: 'airpods', up: this.state.audio.available });
      this.state.lastUpdated = new Date().toISOString();
      return;
    }
    if (this.state.connection !== 'connected') {
      if (this.state.device) this.state.audio = await this.native.request('audioStatus', { address: this.state.device.address, name: this.state.device.name });
      return;
    }
    const result = await this.headset.read();
    if (generation !== undefined && (this.stopped || generation !== this.machine.epoch || this.state.connection !== 'connected')) return;
    // A physical-button notification can arrive while the rest of the snapshot
    // (EQ, multipoint, etc.) is still being read. Keep the newest observed mode.
    this.state.settings = { ...result.settings, connectedDevices: result.connectedDevices, mode: this.headset.latestMode ?? result.settings.mode };
    if (result.settings.mode === null) this.state.notice = 'Listening modes are unavailable. Reconnect to read the headphone profiles.';
    for (const warning of result.warnings) this.log(warning);
    if (this.state.device) {
      try {
        const audio = await this.native.request('audioStatus', { address: this.state.device.address, name: this.state.device.name });
        if (generation !== undefined && (this.stopped || generation !== this.machine.epoch)) return;
        this.state.audio = audio;
      }
      catch (e) { if (generation !== undefined && generation !== this.machine.epoch) return; this.state.audio = emptyAudio(); this.log(`Audio status unavailable: ${(e as Error).message}`); }
    }
    this.state.lastUpdated = new Date().toISOString();
  }
  async suspend() {
    this.dispatch({ type: 'suspend' });
    this.state.settings = emptySettings(); this.state.audio = emptyAudio(); this.publish();
    await this.headset.close().catch(() => {});
  }
  resume() {
    if (!this.dispatch({ type: 'resume' })) return;
    this.publish(); this.syncDevices(); this.syncAudio();
  }
  stop() { clearInterval(this.sourceTimer); this.dispatch({ type: 'stop' }); clearInterval(this.devicePollTimer); clearInterval(this.audioPollTimer); clearInterval(this.pollTimer); clearInterval(this.modePollTimer); }
}
