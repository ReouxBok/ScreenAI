import { describe, expect, it } from 'vitest';
import { actionCategories, actionPolicyText, applyRestrictionChanges, policyDecision, restrictionChanges } from '../../../src/utils/action-policy.js';

describe('user action permissions', () => {
  it.each([
    ['Ne l’enregistre pas', 'save', 'deny'],
    ['Crée ce rendez-vous mais ne l’enregistre pas', 'save', 'deny'],
    ['Ne supprime jamais de document', 'delete', 'deny'],
    ['Demande-moi avant d’envoyer un message', 'send', 'confirm'],
    ['N’envoie rien sans mon accord', 'send', 'confirm'],
    ['Attends ma confirmation avant de payer', 'payment', 'confirm'],
    ['Tu peux maintenant enregistrer', 'save', 'allow'],
    ['Ne demande plus avant d’envoyer', 'send', 'allow']
  ])('interprets an explicit instruction: %s', (text, action, decision) => {
    expect(restrictionChanges(text)).toContainEqual({ action, decision });
  });
  it('does not turn an explanation into a restriction or lift one from an unfinished transcript', () => {
    expect(restrictionChanges('Explique comment ne pas envoyer ce message')).toEqual([]);
    expect(restrictionChanges('Tu peux maintenant enregistrer', { allowRelaxation: false })).toEqual([]);
  });
  it('preserves scoped restrictions across mode changes and unrelated user turns', () => {
    let rules = applyRestrictionChanges([], restrictionChanges('Ne supprime rien. Demande-moi avant d’envoyer'));
    rules = applyRestrictionChanges(rules, restrictionChanges('Ouvre mon agenda'));
    expect(policyDecision({ mode: 'full', rules }, ['delete'], 'low')).toBe('deny');
    expect(policyDecision({ mode: 'full', rules }, ['send'], 'low')).toBe('confirm');
    expect(policyDecision({ mode: 'full', rules }, ['navigate'], 'sensitive')).toBe('allow');
    rules = applyRestrictionChanges(rules, restrictionChanges('Tu peux maintenant envoyer'));
    expect(policyDecision({ mode: 'full', rules }, ['send'], 'sensitive')).toBe('allow');
    expect(policyDecision({ mode: 'full', rules }, ['delete'])).toBe('deny');
  });
  it.each([
    ['ask', 'low', 'confirm'], ['ask', 'sensitive', 'confirm'],
    ['balanced', 'low', 'allow'], ['balanced', 'sensitive', 'confirm'],
    ['full', 'low', 'allow'], ['full', 'sensitive', 'allow']
  ])('uses the selected mode as the default: %s / %s', (mode, risk, expected) => {
    expect(policyDecision({ mode, rules: [] }, ['navigate'], risk)).toBe(expected);
  });
  it('identifies Save, send and ordinary navigation separately', () => {
    expect(actionCategories({ type: 'clickable', text: 'Enregistrer', buttonType: 'submit' })).toEqual(['save']);
    expect(actionCategories({ type: 'clickable', text: 'Envoyer le message' })).toEqual(['send']);
    expect(actionCategories({ type: 'clickable', text: 'Compte Google', external: true })).toEqual(['navigate']);
    expect(actionCategories({}, 'text_input')).toEqual(['fill']);
  });
  it('includes a revision and the active restrictions in the agent notification', () => {
    const text = actionPolicyText({ revision: 4, mode: 'full', rules: [{ action: 'delete', decision: 'deny' }] });
    expect(text).toContain('révision 4'); expect(text).toContain('Accès complet');
    expect(text).toContain('Interdit par le membre : supprimer');
  });
});
