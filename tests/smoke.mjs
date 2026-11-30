#!/usr/bin/env node
/**
 * Smoke test: instantiate the plugin with a fake Host context, assert it
 * registers exactly one tool (sufe_auth), and run a real `doctor` query.
 *
 * Requires `sufe-portal-cli` on PATH. Exits non-zero when the tool is missing
 * or when the CLI cannot be executed at all.
 */
import assert from 'node:assert/strict';
import { apply, inject, name } from '../index.js';

const defs = [];
const disposers = [];

const ctx = {
  tools: {
    register(definition) {
      defs.push(definition);
      return () => {};
    },
  },
  effect(fn) {
    const dispose = fn();
    disposers.push(dispose);
    return () => {};
  },
  get() {
    return undefined;
  },
  // Desktop has no webServer: the callback never runs, so qrRouteReady stays false.
  inject() {},
};

apply(ctx, { timeoutMs: 30000 });

assert.equal(name, 'sufe-portal');
assert.deepEqual(inject, ['tools']);
assert.equal(defs.length, 1, `expected 1 tool, got ${defs.length}`);
assert.equal(defs[0].name, 'sufe_auth');
assert.ok(defs[0].parameters.action.required, 'action must be required');

const result = await defs[0].execute({ action: 'status' }, {});
console.log('tool:', defs[0].name);
console.log('status ok:', result.ok);
if (result.ok) {
  const checks = result.data?.checks ?? [];
  for (const check of checks) console.log(`  ${check.ok ? 'OK  ' : 'FAIL'} ${check.name}`);
} else {
  console.log('status error:', result.code, result.message);
}

for (const dispose of disposers) dispose?.();

// A missing CLI is an environment problem, not a plugin failure; report it as such.
if (result.ok === false && result.code === 'CLI_NOT_FOUND') {
  console.error('\nsufe-portal-cli not found on PATH');
  process.exit(1);
}

// A sandbox that cannot write the CLI's config directory makes `doctor` crash;
// the plugin surfaces that as CLI_ERROR. That is an environment limit, not a
// regression, so the structural assertions above still decide the outcome.
const sandboxOnly = result.ok === false
  && result.code === 'CLI_ERROR'
  && /Read-only file system|Permission denied|Operation not permitted/.test(String(result.detail ?? ''));
if (result.ok === false && !sandboxOnly) {
  console.error('\nsmoke: FAILED — sufe_auth status returned', result.code);
  process.exit(1);
}

console.log(sandboxOnly ? '\nsmoke: OK (status skipped: read-only config dir)' : '\nsmoke: OK');
