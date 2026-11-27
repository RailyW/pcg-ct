import { readFileSync } from 'node:fs';

const before = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const after = JSON.parse(readFileSync(process.argv[3], 'utf8'));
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
  const beforeVisits = row.attempts.map((attempt) => `${attempt.index}:${attempt.status}:${attempt.visits}`).join(',');
  const afterVisits = other.attempts.map((attempt) => `${attempt.index}:${attempt.status}:${attempt.visits}`).join(',');
  if (beforeVisits !== afterVisits) {
    failed = true;
    console.log(`MISMATCH ${row.seed}.attempts: ${beforeVisits} -> ${afterVisits}`);
  }
  console.log(`${row.seed}\t${row.ms}ms -> ${other.ms}ms\tvisits ${beforeVisits}`);
}
console.log(failed ? 'SEMANTICS CHANGED' : 'SEMANTICS IDENTICAL');
process.exitCode = failed ? 1 : 0;
