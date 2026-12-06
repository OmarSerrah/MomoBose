import { describe, expect, it } from 'vitest';
import { validate } from '../electron/validate';

describe('validate', () => {
  it('accepts Sony equalizer, ambient and feature commands', () => {
    expect(validate({ type: 'sonyEq', values: [0, 1, -1, 2, -10, 10] }).type).toBe('sonyEq');
    expect(validate({ type: 'sonyEq', preset: 255 }).type).toBe('sonyEq');
    expect(validate({ type: 'sonyAmbient', level: 20, focusOnVoice: false }).type).toBe('sonyAmbient');
    for (const setting of ['speakToChat', 'touchSensor', 'wearingDetection', 'dsee']) expect(validate({ type: 'sonySwitch', setting, value: true }).type).toBe('sonySwitch');
  });
  it('rejects malformed Sony commands', () => {
    for (const bad of [{ type: 'sonyEq' }, { type: 'sonyEq', values: [0, 0, 0] }, { type: 'sonyEq', values: [0, 0, 0, 0, 0, 11] }, { type: 'sonyEq', values: [0, 0, 0, 0, 0, 0.5] }, { type: 'sonyEq', preset: 256 }, { type: 'sonyEq', preset: -1 },
      { type: 'sonyAmbient', level: 0, focusOnVoice: true }, { type: 'sonyAmbient', level: 21, focusOnVoice: true }, { type: 'sonyAmbient', level: 5, focusOnVoice: 'yes' },
      { type: 'sonySwitch', setting: 'other', value: true }, { type: 'sonySwitch', setting: 'dsee', value: 1 }]) expect(() => validate(bad)).toThrow();
  });
  it('keeps existing validation', () => {
    expect(() => validate({ type: 'nope' })).toThrow('Unknown action.');
    expect(() => validate(null)).toThrow();
    expect(() => validate({ type: 'volume', value: 101 })).toThrow();
    expect(() => validate({ type: 'connect', address: 'x' })).toThrow();
    expect(validate({ type: 'connect', address: 'x', confirmedQc45: false }).type).toBe('connect');
    expect(() => validate({ type: 'eq', value: [0, 0] })).toThrow();
  });
});
