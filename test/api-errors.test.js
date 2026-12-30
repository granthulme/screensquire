import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiErrorKeyOf, detectJsonApiError, extractRequestMeta, toShapePreview } from '../widget/context.js';
import { REDACTED, toPlain } from '../widget/redact.js';
import { buildTriageContextEntry, createProblemStore, problemSignature } from '../widget/triage.js';

const plain = (value) => toPlain(value, { depth: 5, items: 30, text: 500, nodes: 400 }); // as the recorder does
const detect = (value) => detectJsonApiError(plain(value));

test('GraphQL errors are found, one or many, also in a batch', () => {
  assert.deepEqual(detect({ data: null, errors: [{ message: ' Insufficient funds ', extensions: { code: 'FUNDS' } }] }), { kind: 'graphql', message: 'Insufficient funds', code: 'FUNDS' });
  assert.deepEqual(detect({ errors: [{ path: ['x'] }, { message: 'A' }, 'B'] }), { kind: 'graphql', message: 'A', count: 2 });
  assert.equal(detect({ errors: [{ message: 'x'.repeat(400) }] }).message.length, 160);

  const batch = Array.from({ length: 12 }, (_, i) => (i % 4 === 3 ? { data: null, errors: [{ message: `Bad ${i}`, path: ['a', 'b'], extensions: { code: 'NOPE', more: { deep: [1] } } }] } : { data: { items: [1, 2, 3] } }));
  assert.deepEqual(detect(batch), { kind: 'graphql', message: 'Bad 3', code: 'NOPE', batchIndex: 3, count: 3 });
});

test('a cut list of errors gives a lower bound', () => {
  const errors = Array.from({ length: 45 }, (_, i) => ({ message: `E${i}` }));
  assert.deepEqual(detect({ errors }), { kind: 'graphql', message: 'E0', count: 30, countTruncated: true });
  const batch = errors.map((e) => ({ errors: [e] }));
  assert.deepEqual(detect(batch), { kind: 'graphql', message: 'E0', batchIndex: 0, count: 30, countTruncated: true });
  assert.equal(detect({ errors: errors.slice(0, 30) }).countTruncated, undefined);
});

test('JSON-RPC 2.0 errors are found, alone and in a batch', () => {
  assert.deepEqual(detect({ jsonrpc: '2.0', id: 7, error: { code: -32603, message: 'Internal error' } }), { kind: 'jsonrpc', message: 'Internal error', code: -32603, rpcId: 7 });
  assert.deepEqual(detect({ jsonrpc: '2.0', error: { code: -32000 } }), { kind: 'jsonrpc', message: 'Error -32000', code: -32000 });
  assert.equal(detect({ jsonrpc: '2.0', error: 'boom' }).message, 'boom');
  assert.deepEqual(detect([{ jsonrpc: '2.0', id: 1, result: 1 }, { jsonrpc: '2.0', id: 'b', error: { code: 1, message: 'No' } }]), { kind: 'jsonrpc', message: 'No', code: 1, rpcId: 'b', batchIndex: 1 });
});

test('failure envelopes need a description of the error', () => {
  assert.deepEqual(detect({ ok: false, error: 'not_authed' }), { kind: 'envelope', message: 'not_authed' });
  assert.deepEqual(detect({ success: false, message: 'Card declined', code: 'DECLINED' }), { kind: 'envelope', message: 'Card declined', code: 'DECLINED' });
  assert.deepEqual(detect({ success: false, detail: 'Gone', data: {} }), { kind: 'envelope', message: 'Gone' });
  assert.deepEqual(detect({ ok: false, errors: [{ code: 'A1' }, { code: 'A2' }] }), { kind: 'envelope', message: 'Error A1', code: 'A1', count: 2 });
  assert.deepEqual(detect({ error: { message: 'Nope', code: 5 } }), { kind: 'envelope', message: 'Nope', code: 5 });
  assert.deepEqual(detect({ error: 'Nope' }), { kind: 'envelope', message: 'Nope' });
});

test('ordinary answers are not errors', () => {
  const many = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`k${i}`, i]));
  for (const value of [
    { data: { items: [] } }, { ok: true, error: null }, { user: { id: 1 }, errors: [] }, { status: 'idle', success: false }, { ...many, error: 'last sync failed' },
    { error: 'none' }, { error: 'null' }, { error: 'False' }, { error: '' }, { error: {} }, { error: 'x', data: {} }, { error: 'x', result: 1 }, { errors: [{ field: 'a' }] },
    { jsonrpc: '2.0', id: 1, result: {} }, [], [1, 'x', null], [{ error: 'row value' }], null, 5, 'error', true,
  ]) assert.equal(detect(value), null, JSON.stringify(value));
});

test('secrets are gone before an error is described', () => {
  const jwt = 'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.abc';
  const redacted = plain({ errors: [{ message: `Bad Bearer abcdefghijkl and ${jwt}`, extensions: { code: 'X', token: 'SecretTok', password: 'SecretPw' } }] });
  const seen = JSON.stringify([redacted, detectJsonApiError(redacted)]);
  assert.doesNotMatch(seen, /abcdefghijkl|eyJ|SecretTok|SecretPw/);
  assert.ok(detectJsonApiError(redacted).message.includes(REDACTED));
});

test('a request preview has the shape of the body and nothing that was typed', () => {
  const body = {
    email: 'alice@example.com', address: { street: '123 Maple St', zip: 12345 }, agree: true, note: null, password: 'hunter22', tags: ['a', 'bc'],
  };
  assert.deepEqual(JSON.parse(extractRequestMeta(JSON.stringify(body)).preview), {
    email: '<string:17>', address: { street: '<string:12>', zip: '<number>' }, agree: true, note: null, password: REDACTED, tags: ['<string:1>', '<string:2>'],
  });

  const query = 'mutation AddUser { add(email: "alice@example.com") { id } }';
  const meta = extractRequestMeta(JSON.stringify({ query, variables: { name: 'Alice' } }));
  assert.equal(meta.operationName, 'AddUser');
  assert.deepEqual(JSON.parse(meta.preview), { query: `<graphql:${query.length}>`, variables: { name: '<string:5>' } });
  assert.deepEqual(toShapePreview({ query: 'red shoes' }), { query: '<string:9>' });

  assert.deepEqual(toShapePreview({ 'alice@example.com': 'admin', 'bob@example.com': 'user', 'carol@example.net': 'x' }), { '<key:17>': '<string:5>', '<key:15>': '<string:4>', '<key:17>#2': '<string:1>' });
  assert.deepEqual(toShapePreview(toPlain(Array.from({ length: 25 }, () => 'typed'), { items: 20 })).slice(-2), ['<string:5>', '… 5 more']);
  const wide = toShapePreview(toPlain(Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, 'typed'])), { items: 20 }));
  assert.equal(wide['…'], '5 more keys');
  assert.ok(extractRequestMeta(JSON.stringify(Array.from({ length: 20 }, () => body))).preview.length <= 500);
  assert.deepEqual(toShapePreview({ a: { b: { c: { d: 'typed' } } } }), { a: { b: { c: '[object]' } } });
});

test('only text that is JSON is read, and operations are named by identifiers', () => {
  for (const body of [null, undefined, '', 'a=1&b=2', '{broken', new URLSearchParams('a=1'), new Blob(['{}']), new ArrayBuffer(2), `{"a":"${'x'.repeat(200_000)}"}`]) assert.equal(extractRequestMeta(body), null);
  assert.equal(extractRequestMeta('"text"'), null);
  assert.equal(extractRequestMeta('"text"', 'application/json; charset=utf-8').preview, '"<string:4>"');
  const nameOf = (body) => extractRequestMeta(JSON.stringify(body)).operationName;
  assert.equal(nameOf({ operationName: ' CreateOrder ', query: 'x' }), 'CreateOrder');
  assert.equal(nameOf({ operationName: 'not a name', query: 'query Real { a }' }), 'Real');
  assert.equal(nameOf({ query: '{ a }' }), null);
  assert.equal(nameOf({ jsonrpc: '2.0', method: 'orders.create' }), 'orders.create');
  assert.equal(nameOf({ jsonrpc: '2.0', method: 'm'.repeat(200) }).length, 80);
  assert.equal(nameOf({ method: 'card' }), null);

  const batch = extractRequestMeta(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'a' }, { jsonrpc: '2.0', id: 'two', method: 'b' }]));
  assert.equal(batch.operationName, null);
  assert.deepEqual([batch.batchOpsById.get('two'), batch.batchOpsByIndex.get(0)], ['b', 'a']);
  assert.equal(nameOf([{ operationName: 'Same', query: 'q' }, { operationName: 'Same', query: 'q' }]), 'Same');
});

test('different errors of one endpoint are different problems, and other signatures stay as they were', () => {
  let id = 0;
  const problem = (url, operationName, error) => {
    const hit = detect(error);
    const summary = `POST ${url} (${operationName}) -> 200 (${hit.kind}: ${hit.message})`;
    return { id: ++id, at: `t${id}`, kind: 'network', method: 'POST', url, status: 200, apiError: true, apiErrorKind: hit.kind, apiErrorKey: apiErrorKeyOf(hit, operationName), operationName, summary, detail: summary };
  };
  const store = createProblemStore();
  const graphql = (message) => problem('/graphql', 'CreateOrder', { errors: [{ message }] });
  const rpc = (method) => problem('/rpc', method, { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Internal error' } });
  store.seed([graphql('Insufficient funds'), graphql('Address required'), graphql('Insufficient funds'), rpc('orders.create'), rpc('billing.charge')]);
  assert.deepEqual(store.list().map((g) => [g.operationName, g.count]), [['billing.charge', 1], ['orders.create', 1], ['CreateOrder', 2], ['CreateOrder', 1]]);
  assert.equal(store.list().at(-1).signature, 'network:POST:200:/graphql:graphql:CreateOrder::Address required');
  const [entry] = buildTriageContextEntry(store.list());
  assert.deepEqual([entry.apiError, entry.apiErrorKind, entry.operationName], [true, 'jsonrpc', 'billing.charge']);
  assert.equal('apiErrorKey' in entry, false);

  assert.equal(problemSignature({ kind: 'network', method: 'POST', status: 500, url: '/graphql' }), 'network:POST:500:/graphql');
  assert.equal(problemSignature({ kind: 'network', error: 'TypeError', url: '/x?a=1' }), 'network:GET:TypeError:/x');
});
