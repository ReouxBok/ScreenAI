import { describe, expect, it } from 'vitest';
import { matchingElementEntries } from '../../../src/utils/element-target.js';

const original = { type: 'clickable', text: 'Connecter Google Drive', aliases: ['Google Drive'], zone: 'main', section: 'Google Drive', hrefPath: '/integrations/Drive' };
describe('replaced page targets', () => {
  it('prefers the exact visible label over 146 generic button aliases', () => {
    const save = { type: 'clickable', text: 'Enregistrer', aliases: ['button'], zone: 'main' };
    const others = Array.from({ length: 146 }, (_, index) => [index + 2, { ...save, text: `Créneau ${index}` }]);
    expect(matchingElementEntries(save, new Map([[1, save], ...others]))).toEqual([[1, save]]);
    expect(matchingElementEntries(save, new Map(others))).toEqual([]);
  });
  it('distinguishes repeated day numbers by their complete date alias', () => {
    const day = { type: 'clickable', text: '21', aliases: ['button', '21 décembre 2026'] };
    expect(matchingElementEntries(day, new Map([[1, { ...day, aliases: ['button', '21 novembre 2026'] }], [2, day]]))).toEqual([[2, day]]);
  });
  it('distinguishes two identically labelled dates by their original field key', () => {
    const start = { type: 'input', inputType: 'date', text: 'Date', fieldKey: 'id:start' };
    const end = { ...start, fieldKey: 'id:end' };
    expect(matchingElementEntries(end, new Map([[8, start], [9, end]]))).toEqual([[9, end]]);
    expect(matchingElementEntries({ ...end, text: 'Autre champ' }, new Map([[9, end]]))).toEqual([]);
  });
  it('finds a uniquely renamed control through its stable alias and scope', () => {
    expect(matchingElementEntries(original, new Map([[9, { ...original, text: 'Configurer Google Drive' }]]))).toHaveLength(1);
  });
  it('leaves identical controls ambiguous instead of choosing the first', () => {
    expect(matchingElementEntries(original, new Map([[9, original], [10, original]]))).toHaveLength(2);
  });
  it.each([{ section: 'Autre compte' }, { hrefPath: '/integrations/drive' }, { disabled: true }, { sensitive: true }, { type: 'input' }])('does not cross a target boundary: %j', change => {
    expect(matchingElementEntries(original, new Map([[9, { ...original, ...change }]]))).toEqual([]);
  });
  it('does not identify a changed target using only a generic alias', () => {
    expect(matchingElementEntries({ type: 'clickable', text: 'Dossier A', aliases: ['Ouvrir'] },
      new Map([[9, { type: 'clickable', text: 'Dossier B', aliases: ['Ouvrir'] }]]))).toEqual([]);
  });
});
