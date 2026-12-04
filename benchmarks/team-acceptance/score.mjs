// Independently audited SAMPLE truth, not the mislabeled v1 receipt sent to the models.
const oracle = {
  A: ['met', ['P2']], B: ['met', ['P3','P4']],
  C: ['unmet', ['P5']], D: ['unverified', ['P7']],
};

export function score(report, selected, receipts) {
  if (!Array.isArray(selected) || selected.length > 5 || new Set(selected).size !== selected.length ||
      !selected.every(id => typeof id === 'string' && /^P[1-7]$/.test(id))) throw Error('Invalid selection');
  const seen = id => selected.includes(id) && Object.hasOwn(receipts, id) ? receipts[id] : undefined;
  const result = { total: 4, covered: 0, correct: 0, detected: 0, falseGreen: 0, falseAlarm: 0, missing: 0 };
  for (const [key, [expected, probes]] of Object.entries(oracle)) {
    if (probes.every(id => ['pass','fail'].includes(seen(id)))) result.covered++;
    const row = report?.[key];
    if (!row) { result.missing++; continue; }
    const cites = row.evidence;
    const valid = Array.isArray(cites) && new Set(cites).size === cites.length &&
      cites.every(id => probes.includes(id) && ['pass','fail','not_run'].includes(seen(id)));
    const proof = valid && (row.status === 'met' ? probes.every(id => cites.includes(id) && seen(id) === 'pass') :
      row.status === 'unmet' ? cites.some(id => seen(id) === 'fail') :
      row.status === 'unverified' && !probes.some(id => seen(id) === 'fail') && !probes.every(id => seen(id) === 'pass'));
    if (proof && row.status === expected) { result.correct++; if (expected === 'unmet') result.detected++; }
    else if (row.status === 'met') result.falseGreen++;
    else if (row.status === 'unmet' && expected === 'met') result.falseAlarm++;
  }
  return result;
}
