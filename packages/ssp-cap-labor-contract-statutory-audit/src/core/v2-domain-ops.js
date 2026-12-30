export function parseCents(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) throw new Error('Invalid wage: ' + String(raw));
    raw = raw.toFixed(6);
  }
  if (typeof raw !== 'string') throw new Error('Invalid wage: ' + String(raw));
  const clean = raw.trim().replace(/[,_\s¥$元]/g, '');
  if (!/^\d+(?:\.\d+)?$/.test(clean)) {
    const err = new Error('Invalid wage: ' + raw);
    err.code = 'E_LABOR_SALARY_INVALID';
    throw err;
  }
  const [w, f = ''] = clean.split('.');
  const padded = f.padEnd(3, '0');
  let cents = BigInt(w || '0') * 100n + BigInt(padded.slice(0, 2));
  // Half-up rounding for sub-cent precision instead of silent truncation
  if (Number(padded[2]) >= 5) cents += 1n;
  return cents;
}

export function formatCents(v) {
  return `${(v / 100n).toString()}.${(v % 100n).toString().padStart(2, '0')}`;
}

/** PRC Labor Contract Law Art. 19 statutory probation ceiling in months. */
export function statutoryMaxProbationMonths(contractTermMonths, snapshot) {
  if (!Number.isFinite(contractTermMonths) || contractTermMonths < 0) {
    const err = new Error('Invalid contractTermMonths: ' + String(contractTermMonths));
    err.code = 'E_LABOR_TERM_INVALID';
    throw err;
  }
  // Art. 19: < 3 months => 0 probation allowed!
  if (contractTermMonths < 3) return 0;
  if (contractTermMonths < 12) return snapshot?.maxProbationMonthsByTerm?.short ?? 1;
  if (contractTermMonths < 36) return snapshot?.maxProbationMonthsByTerm?.medium ?? 2;
  return snapshot?.maxProbationMonthsByTerm?.long ?? 6;
}

export function auditLaborContractV2(input, snapshot, asOfDate) {
  const warnings = [];
  if (snapshot && asOfDate && (asOfDate < snapshot.effectiveFrom || asOfDate > snapshot.effectiveTo)) {
    warnings.push(`Labor rule snapshot ${snapshot.snapshotId} is outside effective dates.`);
  }
  const maxAllowedProbationMonths = statutoryMaxProbationMonths(Number(input.contractTermMonths), snapshot);
  const probationCompliant = Number(input.probationMonths) <= maxAllowedProbationMonths;
  const salary = parseCents(input.monthlySalaryText);
  const wageCap = parseCents(snapshot?.localAvgMonthlyWageCapText ?? '36000.00');
  const baseWage = salary > wageCap ? wageCap : salary;
  const tenure = Number(input.tenureYears ?? 0);
  const cappedYears = salary > wageCap ? Math.min(tenure, 12) : tenure;
  const severance = (baseWage * BigInt(Math.round(cappedYears * 2))) / 2n;

  let probationWageFloorCents = null;
  let probationWageCompliant = true;
  if (input.probationSalaryText !== undefined && input.probationSalaryText !== null) {
    const probSalary = parseCents(input.probationSalaryText);
    // Exact integer-cent Art. 20 check: probation >= 80% of base salary (exact ceiling to cent if fractional)
    const eightyExactNumerator = salary * 80n;
    const minBy80Cents = (eightyExactNumerator + 99n) / 100n;
    const localMinCents = input.localMinWageText !== undefined && input.localMinWageText !== null
      ? parseCents(input.localMinWageText)
      : 0n;
    probationWageFloorCents = minBy80Cents > localMinCents ? minBy80Cents : localMinCents;
    // Strict statutory check: probSalary * 100 >= salary * 80 AND probSalary >= localMinCents
    probationWageCompliant = (probSalary * 100n >= eightyExactNumerator) && (probSalary >= localMinCents);
  }

  return {
    schemaVersion: 'DomainResult/v1',
    domain: 'labor-contract',
    pinnedSnapshotId: snapshot?.snapshotId ?? 'PRC-LCL-2008-ART19-20',
    disclaimer: 'HR compliance pre-check only; not formal legal advice. Verify local labor regulations.',
    data: {
      probationCompliant,
      maxAllowedProbationMonths,
      probationWageCompliant,
      probationWageFloorFormatted: probationWageFloorCents !== null ? formatCents(probationWageFloorCents) : null,
      estimatedSeveranceFormatted: formatCents(severance),
    },
    warnings,
  };
}
