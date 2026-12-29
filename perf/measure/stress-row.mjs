// A row of a stress verdict: a rule with what broke it, which passes when nothing did.
export const row = (name, violations, extra = {}) => ({
  name,
  value: violations.length,
  limit: 1,
  unit: "violations",
  pass: violations.length === 0,
  violations: violations.slice(0, 20),
  ...extra,
});

// A row for a time bound: missing it alone does not end the run red.
export const slow = (name, violations, extra = {}) => ({ ...row(name, violations, extra), kind: "speed" });

export const rule = (name, violations) => row(name, violations.filter(Boolean));
export const when = (broken, what) => (broken ? [what] : []);
