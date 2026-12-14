import assert from 'node:assert/strict';
import {
  crossCheckDecision,
  proveDecision,
  proveSteps,
  type Decision,
  type Verdict,
} from 'gdp-wired';

function proven(label: string, v: Verdict) {
  assert.ok(v.proven && v.checked, `${label}: ${v.goal} ${v.stuck} ${JSON.stringify(v.witness)}`);
  console.log(`ok   proven: ${label}`);
}

export function decisions(...laws: Decision[]) {
  let checks = 0;
  for (const law of laws) {
    proven(law.name, proveDecision(law));
    const replay = crossCheckDecision(law);
    assert.ok(replay.checked && !replay.failure, replay.failure ?? law.name);
    checks += replay.checked;
  }
  console.log(`ok   decision laws replay as stated (${checks} checks)`);
}

export function provenSteps(
  label: string,
  r: Parameters<typeof proveSteps>[0],
  laws: Parameters<typeof proveSteps>[1],
  steps: Parameters<typeof proveSteps>[2]
) {
  proven(label, proveSteps(r, laws, steps, { search: false }));
  const replay = r.crossCheck(laws, steps);
  assert.ok(replay.checked && !replay.failure, replay.failure ?? label);
  console.log(`ok   rule laws replay as stated (${replay.checked} checks)`);
}

// A timeout/unknown is not a counterexample. Decisions have a satisfying assignment;
// inductive steps must exhibit an actual run from the initial state, not just a bad state.
export function brokenDecision(label: string, law: Decision) {
  const v = proveDecision(law);
  assert.ok(!v.proven && v.stuck === 'sat' && v.witness, `${label}: no witness for ${law.name}`);
  console.log(`ok   broken ${label}: ${JSON.stringify(v.witness)}`);
}

export function brokenRule(label: string, v: Verdict, law: string) {
  assert.ok(!v.proven && v.run && v.goal?.startsWith(law), `${label}: no run for ${law}`);
  console.log(`ok   broken ${label}: refused (${v.run.trace.length} steps)`);
}
