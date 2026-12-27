import { modelForDevice } from '../src/shared/models';
import type { AppState, Headset } from '../src/shared/types';

// The control connection is always in exactly one of these phases. `transition` is the
// only way to move between them, and `nextAttempt` alone decides whether an automatic
// attempt is due. Neither does any I/O, so every case can be tested directly.
export type Phase =
  // No control session. `failures` drives the retry delay; `settling` marks a link that
  // just dropped or woke up, so its reported state needs a moment to become current.
  | { name: 'offline'; failures: number; settling: boolean }
  | { name: 'opening'; failures: number }
  // `failures` is kept until the first full read succeeds, so headphones that accept the
  // connection but never answer still back off.
  | { name: 'online'; failures: number }
  // Deliberately idle, after the user disconnected or AirPods audio moved elsewhere.
  // Released once a signal that was seen going down comes back up.
  | { name: 'held'; audioDown: boolean; linkDown: boolean }
  | { name: 'suspended' }
  | { name: 'stopped' };

export type ConnectionEvent =
  | { type: 'open'; automatic: boolean }
  | { type: 'opened' }
  | { type: 'ready' }
  | { type: 'failed' }
  | { type: 'lost' }
  | { type: 'close' }
  // Fresh readings from the OS. `rose` means the previous reading was down.
  | { type: 'audio'; up: boolean; rose: boolean }
  | { type: 'link'; up: boolean; rose: boolean }
  // AirPods have no control channel: their connection simply follows the audio output.
  | { type: 'airpods'; up: boolean }
  | { type: 'deviceChanged' }
  // Something changed that makes trying again worthwhile (radio on, auto-reconnect enabled).
  | { type: 'reset' }
  | { type: 'suspend' }
  | { type: 'resume' }
  | { type: 'stop' };

const offline = (failures = 0, settling = false): Phase => ({ name: 'offline', failures, settling });

/** Returns the same object when the event does not apply to the current phase. */
export function transition(phase: Phase, event: ConnectionEvent): Phase {
  if (phase.name === 'stopped') return phase;
  switch (event.type) {
    case 'stop': return { name: 'stopped' };
    case 'suspend': return phase.name === 'suspended' ? phase : { name: 'suspended' };
    case 'resume': return phase.name === 'suspended' ? offline(0, true) : phase;
    case 'open': return { name: 'opening', failures: event.automatic && phase.name === 'offline' ? phase.failures : 0 };
    case 'opened': return phase.name === 'opening' ? { name: 'online', failures: phase.failures } : phase;
    case 'ready': return phase.name === 'online' && phase.failures ? { name: 'online', failures: 0 } : phase;
    case 'failed': return phase.name === 'opening' || phase.name === 'online' || phase.name === 'offline' ? offline(phase.failures + 1) : phase;
    // While opening, the attempt itself notices the loss and reports `failed`.
    case 'lost': return phase.name === 'online' ? offline(phase.failures, true) : phase;
    case 'close': return phase.name === 'suspended' ? phase : { name: 'held', audioDown: false, linkDown: false };
    case 'audio': case 'link': {
      if (phase.name === 'offline') return event.rose && event.up && phase.failures ? offline() : phase;
      if (phase.name !== 'held') return phase;
      const key = event.type === 'audio' ? 'audioDown' : 'linkDown';
      if (event.up) return phase[key] ? offline() : phase;
      return phase[key] ? phase : { ...phase, [key]: true };
    }
    case 'airpods':
      if (phase.name === 'opening' || phase.name === 'suspended') return phase;
      if (event.up) return phase.name === 'online' ? phase : { name: 'online', failures: 0 };
      // Never pull AirPods back from another device that took over their audio.
      return phase.name === 'online' ? { name: 'held', audioDown: true, linkDown: false } : phase;
    case 'deviceChanged': return phase.name === 'opening' || phase.name === 'suspended' ? phase : offline();
    case 'reset': return phase.name === 'offline' || phase.name === 'held' ? offline() : phase;
  }
}

export interface AttemptContext {
  /** False until startup finishes. */
  automatic: boolean;
  radioReady: boolean;
  autoReconnect: boolean;
  savedAddress: string | null;
  /** The selected headphones as last reported by the OS; null when no longer paired. */
  device: Headset | null;
}
export interface Attempt {
  // attach: open only the control channel on a link the OS already has. Never touches audio.
  // reconnect: bring the whole connection up. Only with auto-reconnect on.
  // wake: leave `suspended` even though the OS never reported a resume.
  kind: 'attach' | 'reconnect' | 'wake';
  address: string | null;
  delay: number;
  slow: boolean;
}

const SLOW = 60000;
const reconnectDelays = [3000, 7000, 15000, 30000];
// Without auto-reconnect the user did not ask for persistence, so go gently.
const attachDelays = [15000, 30000];

/**
 * The next automatic attempt, or null when there is nothing worth trying.
 * Offline headphones that could be controlled always get an answer here, however many
 * attempts have failed: that is what keeps the app from getting stuck.
 */
export function nextAttempt(phase: Phase, context: AttemptContext): Attempt | null {
  if (!context.automatic) return null;
  if (phase.name === 'suspended') return { kind: 'wake', address: null, delay: SLOW, slow: false };
  const { device } = context;
  if (phase.name !== 'offline' || !context.radioReady || !device) return null;
  const { family } = modelForDevice(device);
  const { failures } = phase;
  if (device.connected && (family === 'bose' || family === 'sony')) {
    const delay = failures ? (context.autoReconnect ? reconnectDelays : attachDelays)[failures - 1] : phase.settling ? 1000 : 0;
    return { kind: 'attach', address: device.address, delay: delay ?? SLOW, slow: delay === undefined };
  }
  // Never auto-confirm an unidentified device: only identified models reconnect.
  if (!context.autoReconnect || device.address !== context.savedAddress || family === 'unknown') return null;
  const delay = reconnectDelays[failures];
  return { kind: 'reconnect', address: device.address, delay: delay ?? SLOW, slow: delay === undefined };
}

export class ConnectionMachine {
  phase: Phase = offline();
  /** Changes whenever work started earlier (reads, attempts) no longer applies. */
  epoch = 0;
  dispatch(event: ConnectionEvent): boolean {
    const next = transition(this.phase, event);
    const changed = next !== this.phase;
    this.phase = next;
    if (event.type === 'deviceChanged' || (changed && ['open', 'lost', 'close', 'suspend', 'stop'].includes(event.type))) this.epoch++;
    return changed;
  }
  get status(): AppState['connection'] {
    return this.phase.name === 'online' ? 'connected' : this.phase.name === 'opening' ? 'connecting' : 'disconnected';
  }
}
