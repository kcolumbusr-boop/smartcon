// 결제 워커 시험 — 실제 토스·Cloudflare에 접속하지 않음 (가짜 응답 사용)
// 실행: node --test worker/payment.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './payment.js';

const ORDER = 'SC-M30-mt9japq2-6FULVpvb';
const DAY = 86400000;

// 토스 결제 객체 흉내
const payment = (status, extra = {}) => ({
  orderId: ORDER, paymentKey: 'pk_test', status, totalAmount: 5900, method: '카드',
  approvedAt: new Date().toISOString(), receipt: { url: 'https://example.test/receipt' }, ...extra
});
const reply = (status, body) => () => new Response(JSON.stringify(body), { status });
const offline = () => { throw new TypeError('network down'); };

function makeKv({ initial = {}, failPut = false } = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  const ttl = new Map();
  return {
    data, ttl,
    get: async (k) => (data.has(k) ? JSON.parse(data.get(k)) : null),
    put: async (k, v, o) => { if (failPut) throw new Error('KV down'); data.set(k, v); ttl.set(k, o && o.expirationTtl); }
  };
}

// confirm = 승인 API 응답, lookup = 주문 조회 API 응답
async function call(path, body, { kv = makeKv(), confirm = offline, lookup = offline } = {}) {
  const calls = [];
  const realFetch = globalThis.fetch;
  const realError = console.error;
  console.error = () => {};
  globalThis.fetch = async (url) => {
    const kind = String(url).endsWith('/confirm') ? 'confirm' : 'lookup';
    calls.push(kind);
    return kind === 'confirm' ? confirm() : lookup(String(url));
  };
  try {
    const res = await worker.fetch(
      new Request('https://worker.test' + path, { method: 'POST', body: JSON.stringify(body) }),
      { TOSS_SECRET_KEY: 'dummy', LICENSE_SIGNING_KEY: 'dummy-signing', LICENSES: kv }
    );
    return { status: res.status, data: await res.json(), calls, kv };
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
  }
}
const confirmBody = { paymentKey: 'pk_test', orderId: ORDER, amount: 5900 };
const saved = (kv) => kv.data.has('order:' + ORDER);

// ---------- 결제가 된 경우: 무슨 일이 있어도 이용권이 나와야 함 ----------

test('정상 승인 → 이용권 발급·기록 저장·검증 통과', async () => {
  const r = await call('/confirm', confirmBody, { confirm: reply(200, payment('DONE')) });
  assert.equal(r.data.ok, true);
  assert.equal(saved(r.kv), true);
  const v = await call('/verify', { token: r.data.token }, { kv: r.kv });
  assert.equal(v.data.active, true);
});

test('승인됐는데 기록 저장이 실패해도 이용권 발급', async () => {
  const r = await call('/confirm', confirmBody, { kv: makeKv({ failPut: true }), confirm: reply(200, payment('DONE')) });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.ok(r.data.token);
});

test('토스가 500을 줬지만 실제로는 결제됨 → 이용권 발급', async () => {
  const r = await call('/confirm', confirmBody, {
    confirm: reply(500, { code: 'FAILED_INTERNAL_SYSTEM_PROCESSING', message: 'x' }), lookup: reply(200, payment('DONE'))
  });
  assert.equal(r.data.ok, true);
  assert.equal(saved(r.kv), true);
});

test('승인 응답이 끊겼지만 실제로는 결제됨 → 이용권 발급', async () => {
  const r = await call('/confirm', confirmBody, { confirm: offline, lookup: reply(200, payment('DONE')) });
  assert.equal(r.data.ok, true);
});

test('늦게 복구돼도 이용 기간은 최초 승인 시각부터', async () => {
  const approvedAt = new Date(Date.now() - 3 * DAY).toISOString();
  const r = await call('/confirm', confirmBody, {
    confirm: reply(400, { code: 'ALREADY_PROCESSED_PAYMENT', message: 'x' }), lookup: reply(200, payment('DONE', { approvedAt }))
  });
  assert.equal(r.data.expiresAt, Date.parse(approvedAt) + 30 * DAY);
});

test('같은 주문을 다시 승인 요청 → 토스를 부르지 않고 재발급', async () => {
  const first = await call('/confirm', confirmBody, { confirm: reply(200, payment('DONE')) });
  const again = await call('/confirm', confirmBody, { kv: first.kv });
  assert.equal(again.data.ok, true);
  assert.equal(again.data.expiresAt, first.data.expiresAt);
  assert.deepEqual(again.calls, []);
});

// ---------- 결제 여부를 아직 모르는 경우: retryable=true ----------

test('일시 오류(PROVIDER_ERROR, 400) + 아직 진행 중 → 재시도 대상', async () => {
  const r = await call('/confirm', confirmBody, {
    confirm: reply(400, { code: 'PROVIDER_ERROR', message: 'x' }), lookup: reply(200, payment('IN_PROGRESS'))
  });
  assert.equal(r.data.ok, false);
  assert.equal(r.data.retryable, true);
});

test('토스와 통신이 완전히 끊김 → 재시도 대상', async () => {
  const r = await call('/confirm', confirmBody);
  assert.equal(r.data.ok, false);
  assert.equal(r.data.retryable, true);
});

test('토스가 아직 처리 중이라고 답함 → 재시도 대상', async () => {
  const r = await call('/confirm', confirmBody, {
    confirm: reply(400, { code: 'ALREADY_PROCESSING_REQUEST', message: 'x' }), lookup: reply(200, payment('IN_PROGRESS'))
  });
  assert.equal(r.data.retryable, true);
});

test('이미 처리된 결제인데 조회가 실패 → 재시도 대상', async () => {
  const r = await call('/confirm', confirmBody, {
    confirm: reply(400, { code: 'ALREADY_PROCESSED_PAYMENT', message: 'x' }), lookup: reply(500, {})
  });
  assert.equal(r.data.retryable, true);
});

// ---------- 결제가 안 된 것이 확실한 경우: 이용권 없음, retryable=false ----------

for (const [name, confirm, lookup] of [
  ['카드 한도초과', reply(403, { code: 'REJECT_CARD_PAYMENT', message: '한도초과' }), reply(200, payment('ABORTED'))],
  ['결제 시간 만료', reply(404, { code: 'NOT_FOUND_PAYMENT_SESSION', message: '만료' }), reply(200, payment('EXPIRED'))],
  ['존재하지 않는 결제', reply(404, { code: 'NOT_FOUND_PAYMENT', message: 'x' }), reply(404, { code: 'NOT_FOUND_PAYMENT' })],
  ['이미 환불된 결제', reply(400, { code: 'ALREADY_PROCESSED_PAYMENT', message: 'x' }), reply(200, payment('CANCELED'))],
  ['금액이 다른 결제', reply(400, { code: 'ALREADY_PROCESSED_PAYMENT', message: 'x' }), reply(200, payment('DONE', { totalAmount: 100 }))]
]) {
  test(`${name} → 이용권 없음·재시도 안 함`, async () => {
    const r = await call('/confirm', confirmBody, { confirm, lookup });
    assert.equal(r.data.ok, false);
    assert.equal(r.data.token, undefined);
    assert.equal(r.data.retryable, false);
    assert.equal(saved(r.kv), false);
  });
}

test('금액 위조 → 토스를 부르지 않고 거절', async () => {
  const r = await call('/confirm', { ...confirmBody, amount: 100 });
  assert.equal(r.status, 400);
  assert.deepEqual(r.calls, []);
});

// ---------- 이용 중 재구매: 남은 기간 뒤에 이어 붙임 ----------

const PREV = 'SC-Y365-mt9japq1-PREVORDR';
const prevRecord = (extra = {}) => ({ orderId: PREV, plan: 'Y365', status: 'DONE', expiresAt: Date.now() + 100 * DAY, ...extra });
const kvWithPrev = (extra) => makeKv({ initial: { ['order:' + PREV]: prevRecord(extra) } });
const renewal = (extra = {}) => payment('DONE', { metadata: { prevOrderId: PREV }, ...extra });
const daysLeft = (r) => Math.round((r.data.expiresAt - Date.now()) / DAY);
const byOrder = (map) => (url) => {
  const hit = Object.entries(map).find(([id]) => url.endsWith(id));
  return hit ? reply(200, hit[1])() : reply(404, { code: 'NOT_FOUND_PAYMENT' })();
};

test('이용 중 재구매 → 남은 100일 + 30일', async () => {
  const r = await call('/confirm', confirmBody, { kv: kvWithPrev(), confirm: reply(200, renewal()) });
  assert.equal(daysLeft(r), 130);
});

test('재구매 승인을 다시 요청해도 기간이 또 늘지 않음', async () => {
  const first = await call('/confirm', confirmBody, { kv: kvWithPrev(), confirm: reply(200, renewal()) });
  const again = await call('/confirm', confirmBody, { kv: first.kv });
  assert.equal(again.data.expiresAt, first.data.expiresAt);
});

test('재구매 주문의 기록이 없어도 복원하면 합산된 기간 그대로', async () => {
  const r = await call('/restore', { orderId: ORDER }, { kv: kvWithPrev(), lookup: reply(200, renewal()) });
  assert.equal(daysLeft(r), 130);
});

test('이미 끝난 이용권 → 산 날부터 30일', async () => {
  const r = await call('/confirm', confirmBody, { kv: kvWithPrev({ expiresAt: Date.now() - DAY }), confirm: reply(200, renewal()) });
  assert.equal(daysLeft(r), 30);
});

test('환불된 이용권의 남은 기간은 더하지 않음', async () => {
  const r = await call('/confirm', confirmBody, { kv: kvWithPrev({ status: 'REFUNDED' }), confirm: reply(200, renewal()) });
  assert.equal(daysLeft(r), 30);
});

test('이전 주문의 기록이 없으면 토스 결제 내역으로 확인해 합산', async () => {
  const r = await call('/confirm', confirmBody, {
    confirm: reply(200, renewal()), lookup: byOrder({ [PREV]: payment('DONE', { orderId: PREV, totalAmount: 49000 }) })
  });
  assert.equal(daysLeft(r), 395);
});

test('이전 주문을 확인할 수 없으면 짧게 발급하지 않고 재시도', async () => {
  const r = await call('/confirm', confirmBody, { confirm: reply(200, renewal()), lookup: offline });
  assert.equal(r.data.ok, false);
  assert.equal(r.data.retryable, true);
  assert.equal(saved(r.kv), false);
});

for (const [name, prevOrderId] of [['결제 안 된', PREV], ['형식이 틀린', 'x'], ['문자열이 아닌', { a: 1 }], ['자기 자신인', ORDER]]) {
  test(`${name} 이전 주문번호 → 30일만`, async () => {
    const r = await call('/confirm', confirmBody, {
      confirm: reply(200, renewal({ metadata: { prevOrderId } })), lookup: byOrder({ [ORDER]: renewal({ metadata: { prevOrderId } }) })
    });
    assert.equal(daysLeft(r), 30);
  });
}

test('두 주문이 서로를 이전 주문으로 가리켜도 멈추지 않고 끝남', async () => {
  const r = await call('/confirm', confirmBody, {
    confirm: reply(200, renewal()),
    lookup: byOrder({ [PREV]: payment('DONE', { orderId: PREV, totalAmount: 49000, metadata: { prevOrderId: ORDER } }), [ORDER]: renewal() })
  });
  assert.equal(daysLeft(r), 395);
});

// ---------- 복원 횟수 제한: 주문번호 하나당 30일에 5번 ----------

const paidRecord = (extra = {}) => ({
  orderId: ORDER, paymentKey: 'pk_test', plan: 'M30', status: 'DONE', expiresAt: Date.now() + 20 * DAY, ...extra
});
const kvPaid = (more = {}) => makeKv({ initial: { ['order:' + ORDER]: paidRecord(), ...more } });
const restoreTimes = async (n, kv) => {
  const out = [];
  for (let i = 0; i < n; i++) out.push(await call('/restore', { orderId: ORDER }, { kv }));
  return out;
};

test('5번까지 복원되고 남은 횟수를 알려줌, 6번째는 거절', async () => {
  const r = await restoreTimes(6, kvPaid());
  assert.deepEqual(r.slice(0, 5).map((x) => x.data.restoresLeft), [4, 3, 2, 1, 0]);
  assert.equal(r[5].status, 429);
  assert.equal(r[5].data.code, 'RESTORE_LIMIT');
  assert.equal(r[5].data.token, undefined);
  assert.equal(Math.round((r[5].data.retryAt - Date.now()) / DAY), 30);
});

test('30일이 지난 복원 기록은 세지 않음', async () => {
  const old = [31, 32, 33, 34, 35].map((d) => Date.now() - d * DAY).reverse();
  const [r] = await restoreTimes(1, kvPaid({ ['restores:' + ORDER]: old }));
  assert.equal(r.data.ok, true);
  assert.equal(r.data.restoresLeft, 4);
});

test('복원 횟수는 주문마다 따로 셈', async () => {
  const kv = kvPaid({ ['order:' + PREV]: prevRecord() });
  await restoreTimes(6, kv);
  const r = await call('/restore', { orderId: PREV }, { kv });
  assert.equal(r.data.restoresLeft, 4);
});

test('실패한 복원(만료)은 횟수에 넣지 않음', async () => {
  const kv = makeKv({ initial: { ['order:' + ORDER]: paidRecord({ expiresAt: Date.now() - DAY }) } });
  const [r] = await restoreTimes(1, kv);
  assert.equal(r.status, 410);
  assert.equal(kv.data.has('restores:' + ORDER), false);
});

test('횟수 저장이 실패해도 산 사람의 복원은 막지 않음', async () => {
  const kv = { ...kvPaid(), put: async () => { throw new Error('KV down'); } };
  const [r] = await restoreTimes(1, kv);
  assert.equal(r.data.ok, true);
});

test('횟수는 주문 기록과 따로 저장되고 30일 뒤 자동 삭제됨', async () => {
  const kv = kvPaid();
  const before = kv.data.get('order:' + ORDER);
  await restoreTimes(1, kv);
  assert.equal(kv.data.get('order:' + ORDER), before);
  assert.equal(kv.ttl.get('restores:' + ORDER), 30 * 86400);
});

test('주문번호만 알고 승인 요청으로 우회 → 이용권을 주지 않음', async () => {
  const r = await call('/confirm', { ...confirmBody, paymentKey: 'guess' }, { kv: kvPaid() });
  assert.equal(r.status, 403);
  assert.equal(r.data.token, undefined);
  assert.equal(r.data.retryable, false);
});

test('기록이 없는 주문도 결제 키가 다르면 우회할 수 없음', async () => {
  const r = await call('/confirm', { ...confirmBody, paymentKey: 'guess' }, {
    confirm: reply(404, { code: 'NOT_FOUND_PAYMENT' }), lookup: reply(200, payment('DONE'))
  });
  assert.equal(r.status, 403);
  assert.equal(r.data.token, undefined);
  assert.equal(saved(r.kv), false);
});

test('산 사람의 승인 재요청은 횟수와 관계없이 됨', async () => {
  const kv = kvPaid();
  await restoreTimes(6, kv);
  const r = await call('/confirm', confirmBody, { kv });
  assert.equal(r.data.ok, true);
});

// ---------- 환불 ----------

const refunded = () => makeKv({ initial: { ['order:' + ORDER]: { orderId: ORDER, plan: 'M30', status: 'REFUNDED' } } });

test('환불 표시된 주문을 다시 승인 요청 → 거절하고 환불 기록 유지', async () => {
  const r = await call('/confirm', confirmBody, {
    kv: refunded(), confirm: reply(400, { code: 'ALREADY_PROCESSED_PAYMENT', message: 'x' }), lookup: reply(200, payment('DONE'))
  });
  assert.equal(r.data.ok, false);
  assert.equal(r.data.retryable, false);
  assert.equal((await r.kv.get('order:' + ORDER)).status, 'REFUNDED');
});

test('환불된 주문의 이용권은 검증에서 회수', async () => {
  const bought = await call('/confirm', confirmBody, { confirm: reply(200, payment('DONE')) });
  const v = await call('/verify', { token: bought.data.token }, { kv: refunded() });
  assert.equal(v.data.active, false);
  assert.equal(v.data.reason, 'revoked');
});

// ---------- 구매 복원 ----------

test('복원: 기록이 없어도 토스에 결제가 있으면 복원하고 기록도 채움', async () => {
  const r = await call('/restore', { orderId: ORDER }, { lookup: reply(200, payment('DONE')) });
  assert.equal(r.data.ok, true);
  assert.equal(saved(r.kv), true);
});

test('복원: 환불 처리된 기록은 토스를 부르지 않고 거절', async () => {
  const r = await call('/restore', { orderId: ORDER }, { kv: refunded(), lookup: reply(200, payment('DONE')) });
  assert.equal(r.status, 404);
  assert.deepEqual(r.calls, []);
});

for (const [name, lookup, status] of [
  ['없는 주문', reply(404, { code: 'NOT_FOUND_PAYMENT' }), 404],
  ['토스에서 환불된 주문', reply(200, payment('CANCELED')), 404],
  ['기간이 끝난 주문', reply(200, payment('DONE', { approvedAt: new Date(Date.now() - 40 * DAY).toISOString() })), 410],
  ['토스 조회 실패', reply(500, {}), 503]
]) {
  test(`복원: ${name} → ${status}`, async () => {
    const r = await call('/restore', { orderId: ORDER }, { lookup });
    assert.equal(r.status, status);
    assert.equal(r.data.ok, false);
    assert.equal(r.data.token, undefined);
  });
}
