/** Check only the authored body. A number on its own line may introduce a paragraph on the next line. */
export function incompleteSmartReply(text: string): boolean {
  const courtesy = /^(?:bonjour(?: à (?:vous|tous))?|bonsoir|merci(?: beaucoup| pour votre (?:retour|message))?|bonne (?:journée|soirée)|belle journée|cordialement|bien (?:à vous|cordialement)|à bientôt)[\s!.,]*$/iu;
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  while (lines.length && courtesy.test(lines.at(-1)!)) lines.pop();
  if (!lines.length || /:\s*$/.test(lines.at(-1)!)) return true;
  const marker = /^(?:[-*•]|\d{1,2}[.)])(?:\s|$)/;
  return lines.some((line, index) => {
    const next = lines[index + 1];
    if (/^[-*•]$/.test(line)) return !next || marker.test(next);
    const list = line.replace(/^.*?:\s*(?=\d{1,2}[.)](?:\s|$))/, "");
    if (!/^(?:[-*]\s+)?\d{1,2}[.)](?:\s|$)/.test(list)) return false;
    const steps = list.split(/(?:^|\s)\d{1,2}[.)](?=\s|$)/).slice(1);
    return steps.some((step, position) => !step.trim() &&
      (position < steps.length - 1 || !next || marker.test(next)));
  });
}
