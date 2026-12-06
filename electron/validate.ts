import type { Command } from '../src/shared/types';
export function validate(input: unknown): Command {
  if (!input || typeof input !== 'object') throw new Error('Invalid action.');
  const c = input as Record<string, any>;
  if (!['discover', 'connect', 'disconnect', 'refresh', 'selectOutput', 'sources', 'sourceConnect', 'sourceDisconnect', 'sourceReplace', 'volume', 'mode', 'eq', 'multipoint', 'sidetone', 'sonyEq', 'sonyAmbient', 'sonySwitch', 'preferences', 'openSettings', 'showWindow', 'dismissError', 'quit'].includes(c.type)) throw new Error('Unknown action.');
  if (['sourceConnect', 'sourceDisconnect', 'sourceReplace'].includes(c.type) && (typeof c.address !== 'string' || !/^([a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(c.address))) throw new Error('Invalid source address.');
  if (c.type === 'sourceReplace' && (typeof c.oldAddress !== 'string' || !/^([a-f0-9]{2}:){5}[a-f0-9]{2}$/i.test(c.oldAddress))) throw new Error('Invalid source to replace.');
  if (c.type === 'connect' && (typeof c.address !== 'string' || typeof c.confirmedQc45 !== 'boolean')) throw new Error('Invalid headphone selection.');
  if (c.type === 'connect' && c.existingOnly !== undefined && typeof c.existingOnly !== 'boolean') throw new Error('Invalid connection mode.');
  if (['mode', 'sidetone'].includes(c.type) && !Number.isInteger(c.value)) throw new Error('Invalid setting.');
  if (c.type === 'volume' && (!Number.isInteger(c.value) || c.value < 0 || c.value > 100)) throw new Error('Volume must be between 0 and 100.');
  if (c.type === 'preferences' && c.value?.appearance !== undefined && !['system', 'light', 'dark'].includes(c.value.appearance)) throw new Error('Choose System, Light, or Dark.');
  if (c.type === 'eq' && (!Array.isArray(c.value) || c.value.length !== 3 || !c.value.every((v: unknown) => Number.isInteger(v) && Number(v) >= -10 && Number(v) <= 10))) throw new Error('Invalid equalizer.');
  if (c.type === 'sonyEq') {
    const { values, preset } = c;
    if (values === undefined && preset === undefined) throw new Error('Invalid equalizer.');
    if (values !== undefined && (!Array.isArray(values) || values.length !== 6 || !values.every((v: unknown) => Number.isInteger(v) && Number(v) >= -10 && Number(v) <= 10))) throw new Error('Invalid equalizer.');
    if (preset !== undefined && (!Number.isInteger(preset) || preset < 0 || preset > 255)) throw new Error('Invalid equalizer preset.');
  }
  if (c.type === 'sonyAmbient' && (!Number.isInteger(c.level) || c.level < 1 || c.level > 20 || typeof c.focusOnVoice !== 'boolean')) throw new Error('Invalid ambient sound setting.');
  if (c.type === 'sonySwitch' && (!['speakToChat', 'touchSensor', 'wearingDetection', 'dsee'].includes(c.setting) || typeof c.value !== 'boolean')) throw new Error('Invalid headphone feature setting.');
  if (c.type === 'multipoint' && typeof c.value !== 'boolean') throw new Error('Invalid multipoint setting.');
  if (c.type === 'preferences' && (!c.value || typeof c.value !== 'object' || Array.isArray(c.value))) throw new Error('Invalid preferences.');
  if (c.type === 'openSettings' && !['bluetooth', 'sound', 'permissions', 'airpods'].includes(c.page)) throw new Error('Unknown settings page.');
  return c as Command;
}
