import { describe, expect, it } from 'vitest';
import { parseHints } from './chrome.js';
import { initials, personColor } from './theme.js';

describe('person badges', () => {
  it('uses two letters, from two name parts when there are two', () => {
    expect(initials('Hemant')).toBe('HE');
    expect(initials('ravi.kumar')).toBe('RK');
    expect(initials('a_b-c')).toBe('AB');
    expect(initials('q')).toBe('Q ');
    expect(initials('')).toBe('? ');
  });
  it('gives a person the same colour every time, whatever the case', () => {
    expect(personColor('Priya')).toBe(personColor('priya'));
    expect(personColor('Priya')).toMatch(/^#[0-9A-F]{6}$/);
  });
});

describe('status bar hints', () => {
  it('splits on wide gaps and middle dots into key and label', () => {
    expect(parseHints('↑↓ choose · enter open   esc back')).toEqual([
      { key: '↑↓', label: 'choose' },
      { key: 'enter', label: 'open' },
      { key: 'esc', label: 'back' },
    ]);
  });
  it('keeps multi-word labels and a key with no label', () => {
    expect(parseHints('esc back to chat · /')).toEqual([{ key: 'esc', label: 'back to chat' }, { key: '/', label: '' }]);
    expect(parseHints('')).toEqual([]);
  });
});
