// The contract between infra/n8n/workflows/blueflare-sync-cycle.json and the worker: n8n calls exactly
// the phases of backend/src/workerPhases.js, in that order, and leaves every error to the worker. A
// drifted workflow would abort each cycle halfway, and the worker's fallback would never start because
// n8n keeps beginning cycles. The file may be a UI export: only what matters is checked, by following
// the connections.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorkerPhases } from '../backend/src/workerPhases.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'infra/n8n/workflows');
const BASE = 'http://worker:3300/internal/worker';
const text = readFileSync(path.join(dir, 'blueflare-sync-cycle.json'), 'utf8');
const workflow = JSON.parse(text);
const compose = readFileSync(path.join(root, 'infra/compose.yml'), 'utf8');
const phases = createWorkerPhases({
  config: { syncProviders: [], mdblistApiKeys: [] },
  headProviders: [{ name: 'nguonc' }, { name: 'kkphim' }] // worker.js `providers`; worker-cycle-n8n.test.js checks the real worker
}).map((phase) => phase.name);

const node = (name) => workflow.nodes.find((entry) => entry.name === name);
/** Names of the nodes connected to output `output` of `name`. */
const next = (name, output = 0) => (workflow.connections[name]?.main?.[output] ?? []).map((link) => link.node);
const only = (names) => { assert.equal(names.length, 1, JSON.stringify(names)); return names[0]; };
const statusCodes = (entry) => entry.parameters.conditions.conditions.map((condition) => {
  assert.equal(condition.leftValue, '={{ $json.statusCode }}');
  assert.equal(condition.operator.operation, 'equals');
  return condition.rightValue;
});

test('ids and file names: deploy.sh imports each file and publishes its id', () => {
  for (const file of readdirSync(dir)) {
    const { id, name } = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
    assert.equal(file, id + '.json');
    assert.match(id, /^[a-z0-9-]+$/);
    assert.ok(name);
  }
});

test('trigger, begin, then: started runs the cycle, 409 is a skipped tick, anything else an error', () => {
  const triggers = workflow.nodes.filter((entry) => /trigger$/i.test(entry.type));
  assert.equal(triggers.length, 1);
  assert.deepEqual(triggers[0].parameters.rule.interval, [{ field: 'minutes', minutesInterval: 15 }]);

  const begin = node(only(next(triggers[0].name)));
  assert.equal(begin.parameters.url, BASE + '/cycle');
  assert.match(begin.parameters.jsonBody, /executionId: \$execution\.id/);
  assert.deepEqual([begin.retryOnFail, begin.maxTries, begin.waitBetweenTries], [true, 3, 5000], 'safe: the worker knows the execution id');
  assert.deepEqual(begin.parameters.options.response.response, { neverError: true, fullResponse: true });

  const started = node(only(next(begin.name)));
  assert.deepEqual(statusCodes(started), [200, 201]);
  const busy = node(only(next(started.name, 1)));
  assert.deepEqual(statusCodes(busy), [409]);
  assert.equal(node(only(next(busy.name, 0))).type, 'n8n-nodes-base.noOp');
  assert.equal(node(only(next(busy.name, 1))).type, 'n8n-nodes-base.stopAndError');
});

test('the chain calls every phase once, in registry order, then end', () => {
  const begin = workflow.nodes.find((entry) => entry.parameters.url === BASE + '/cycle').name;
  const cycle = `=${BASE}/cycle/{{ $('${begin}').first().json.body.cycleId }}`;
  const chain = [];
  for (let name = only(next(only(next(begin)), 0)); chain.at(-1) !== 'end'; [name] = next(name)) {
    assert.ok(next(name).length === 1 && !chain.includes(name), 'linear');
    chain.push(name);
  }
  assert.deepEqual(chain.map((name) => node(name).parameters.url), [...phases.map((name) => cycle + '/phase/' + name), cycle + '/end']);
  assert.deepEqual(chain, [...phases.map((name, index) => String(index + 1).padStart(2, '0') + ' ' + name), 'end']);
  for (const name of chain) {
    const { retryOnFail = false, onError = 'stopWorkflow', continueOnFail = false, parameters, disabled = false } = node(name);
    assert.deepEqual({ retryOnFail, onError, continueOnFail, disabled }, { retryOnFail: false, onError: 'stopWorkflow', continueOnFail: false, disabled: false }, name);
    assert.equal(parameters.options.response?.response?.neverError ?? false, false, name);
    if (name !== 'end') assert.equal(parameters.options.timeout, 2100000, name + ': longer than any cycle (35 min deadline)');
  }
});

test('after end: a phase that failed turns the execution red, with its name and error; nothing else does', () => {
  const check = node(only(next('end')));
  assert.equal(check.type, 'n8n-nodes-base.if');
  const [condition, ...others] = check.parameters.conditions.conditions;
  assert.deepEqual([condition.operator, condition.rightValue, others], [{ type: 'number', operation: 'gt' }, 0, []]);
  assert.deepEqual(next(check.name, 1), [], 'no failed phase: the execution ends here, green');
  const red = node(only(next(check.name, 0)));
  assert.equal(red.type, 'n8n-nodes-base.stopAndError');
  // The expressions as n8n evaluates them, on answers of the worker's `end`.
  const evaluate = (expression, $json) => new Function('$json', 'return ' + expression.match(/^=\{\{(.*)\}\}$/s)[1])($json);
  const failedPhases = [{ name: 'a', error: 'boom' }, { name: 'b', error: 'all 8 items failed' }];
  assert.equal(evaluate(condition.leftValue, { failedPhases }), 2);
  assert.equal(evaluate(condition.leftValue, { failedPhases: [] }), 0);
  assert.equal(evaluate(condition.leftValue, {}), 0, 'an older worker does not list them');
  assert.equal(evaluate(red.parameters.errorMessage, { failedPhases }), 'a: boom | b: all 8 items failed');
});

test('only the worker is called, with the token from the environment; no credentials, code or model nodes', () => {
  const allowed = ['httpRequest', 'if', 'noOp', 'scheduleTrigger', 'stickyNote', 'stopAndError'].map((type) => 'n8n-nodes-base.' + type);
  for (const entry of workflow.nodes) {
    assert.ok(allowed.includes(entry.type), entry.name + ': ' + entry.type);
    assert.equal(entry.credentials, undefined, entry.name);
    if (entry.type !== 'n8n-nodes-base.httpRequest') continue;
    assert.equal(entry.parameters.method, 'POST');
    assert.ok(entry.parameters.url.replace(/^=/, '').startsWith(BASE + '/cycle'), entry.name);
    assert.deepEqual(entry.parameters.headerParameters.parameters, [{ name: 'Authorization', value: '=Bearer {{ $env.WORKER_CONTROL_TOKEN }}' }]);
  }
  assert.deepEqual([...new Set(text.match(/https?:\/\/[^/"\s]+/g))], ['http://worker:3300']);
  assert.doesNotMatch(text, /[A-Za-z0-9_-]{32,}/, 'looks like a secret');
  assert.deepEqual(Object.keys(workflow.pinData ?? {}), [], 'pinned data would replace real calls');
});

test('compose: the worker listens where the workflow calls it, n8n is pinned and on no other network', () => {
  const service = (name) => compose.match(new RegExp('\\n  ' + name + ':\\n([\\s\\S]*?)(?=\\n  [a-z#]|\\n[a-z])'))[1];
  const worker = service('worker');
  const [, host] = worker.match(/WORKER_CONTROL_HOST: (\S+)/);
  assert.ok(worker.includes('ipv4_address: ' + host));
  assert.match(worker, /WORKER_CONTROL_PORT: "3300"/);
  const n8n = service('n8n');
  assert.deepEqual(n8n.split('    networks:\n')[1].match(/^ {6}[a-z0-9-]+(?=:)/gm).map((name) => name.trim()), ['n8n-ui', 'orchestrator']);
  assert.match(n8n, /- "127\.0\.0\.1:5678:5678"/);
  const [, image] = n8n.match(/N8N_IMAGE:-(n8nio\/n8n:\d+\.\d+\.\d+)\}/);
  assert.ok(readFileSync(path.join(root, 'backend/.env.example'), 'utf8').includes('# N8N_IMAGE=' + image + '\n'));
});
