import { readFileSync } from 'node:fs';

const before = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const after = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const allowVisitReduction = process.argv.includes('--allow-visit-reduction');
const fields = ['assignment', 'enclosure', 'covered', 'hash', 'degradations'];
let failed = false;
for (const [index, row] of before.entries()) {
  const other = after[index];
  for (const field of fields) {
    const left = JSON.stringify(row[field]);
    const right = JSON.stringify(other[field]);
    if (left !== right) {
      failed = true;
      console.log(`MISMATCH ${row.seed}.${field}`);
      console.log('  before', left);
      console.log('  after ', right);
    }
  }
  const attemptShape = (attempt) => `${attempt.index}:${attempt.status}:${attempt.degradation ?? null}`;
  const beforeAttempts = row.attempts.map(attemptShape).join(',');
  const afterAttempts = other.attempts.map(attemptShape).join(',');
  if (beforeAttempts !== afterAttempts) {
    failed = true;
    console.log(`MISMATCH ${row.seed}.attempt sequence: ${beforeAttempts} -> ${afterAttempts}`);
  }
  const beforeVisits = row.attempts.map((attempt) => `${attempt.index}:${attempt.status}:${attempt.visits}`).join(',');
  const afterVisits = other.attempts.map((attempt) => `${attempt.index}:${attempt.status}:${attempt.visits}`).join(',');
  for (const [attemptIndex, attempt] of row.attempts.entries()) {
    const otherAttempt = other.attempts[attemptIndex];
    if (otherAttempt !== undefined && otherAttempt.visits > attempt.visits) {
      failed = true;
      console.log(`VISITS INCREASED ${row.seed}.attempt ${attempt.index}: ${attempt.visits} -> ${otherAttempt.visits}`);
    }
  }
  if (!allowVisitReduction && beforeVisits !== afterVisits) {
    failed = true;
    console.log(`MISMATCH ${row.seed}.attempts: ${beforeVisits} -> ${afterVisits}`);
  }
  console.log(`${row.seed}\t${row.ms}ms -> ${other.ms}ms\tvisits ${beforeVisits} -> ${afterVisits}`);
}
console.log(failed ? 'SEMANTICS CHANGED' : allowVisitReduction
  ? 'SEMANTICS IDENTICAL; VISITS NON-INCREASING'
  : 'SEMANTICS IDENTICAL');
process.exitCode = failed ? 1 : 0;
