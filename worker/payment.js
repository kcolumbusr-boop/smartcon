// ==================================================================
// SmartCon — Pro 이용권 결제 Worker (초안 v1 · 미배포)
// ------------------------------------------------------------------
// Cloudflare Workers · 토스페이먼츠 일반 결제(결제창) 서버 승인 담당
//
// 흐름:
//   [클라이언트] 결제창 성공 리다이렉트 (paymentKey, orderId, amount)
//     → POST /confirm  : 금액 서버 검증 → 토스 승인 API → 라이선스 토큰 발급
//     → POST /verify   : 토큰 서명·만료·회수(환불) 여부 검증
//     → POST /restore  : 주문번호(=라이선스 키)로 토큰 재발급 (기기 변경 복원)
//
// 시크릿 (wrangler secret put):
//   TOSS_SECRET_KEY      — 토스 시크릿 키 (test_sk_... / live_sk_...)
//   LICENSE_SIGNING_KEY  — 라이선스 HMAC 서명 키 (임의 64자 랜덤 문자열)
// KV 바인딩: LICENSES — 주문 기록 저장 (환불 회수·복원용)
//
// 배포: docs/PAYMENT_DESIGN.md 참조
// ==================================================================

const TOSS_CONFIRM_URL = 'https://api.tosspayments.com/v1/payments/confirm';

// 플랜 정본 — 금액은 반드시 여기(서버)에서 검증. 클라이언트 금액은 신뢰하지 않음.
// index.html의 PRICING(월 5,900 / 연 49,000)과 일치해야 함.
const PLANS = {
  M30:  { amount: 5900,  days: 30,  name: 'SmartCon Pro 30일 이용권' },
  Y365: { amount: 49000, days: 365, name: 'SmartCon Pro 365일 이용권' }
};

// orderId 형식: SC-{plan}-{time36}-{rand} (토스 규격: 6~64자, [A-Za-z0-9_-])
const ORDER_ID_RE = /^SC-(M30|Y365)-[a-z0-9]{1,13}-[A-Za-z0-9_-]{8,32}$/;

// CORS 허용 origin (쿠팡 워커와 동일 정책)
const ALLOWED_ORIGINS = [
  'https://kcolumbusr-boop.github.io',
  'https://smartcon-test.pages.dev',   // 폰 테스트용 Cloudflare Pages (테스트 키 빌드)
  'http://localhost:8765'   // 로컬 개발 서버
];

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' }
  });
}

// ---------- HMAC 서명 유틸 ----------

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function b64urlEncode(str) {
  return btoa(unescape(encodeURIComponent(str)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return decodeURIComponent(escape(atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad)));
}

// 라이선스 토큰: "v1.<payload b64url>.<hmac hex>"
// payload = { oid, plan, iat, exp } (epoch ms)
async function issueLicenseToken({ orderId, plan, approvedAt, expiresAt }, signingKey) {
  const payload = b64urlEncode(JSON.stringify({ oid: orderId, plan, iat: approvedAt, exp: expiresAt }));
  const sig = await hmacSha256Hex(signingKey, 'v1.' + payload);
  return `v1.${payload}.${sig}`;
}

// 토큰 파싱+서명 검증. 실패 시 null, 성공 시 payload 객체 반환.
async function parseLicenseToken(token, signingKey) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const expected = await hmacSha256Hex(signingKey, 'v1.' + parts[1]);
  if (expected !== parts[2]) return null;
  try {
    const payload = JSON.parse(b64urlDecode(parts[1]));
    if (!payload.oid || !payload.plan || !payload.exp) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

// ---------- 토스 승인 ----------

async function confirmWithToss({ paymentKey, orderId, amount }, secretKey) {
  const res = await fetch(TOSS_CONFIRM_URL, {
    method: 'POST',
    headers: {
      'Authorization': 'Basic ' + btoa(secretKey + ':'),
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID()   // 네트워크 재시도 시 이중 승인 방지
    },
    body: JSON.stringify({ paymentKey, orderId, amount })
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { data = { message: text.substring(0, 200) }; }
  if (!res.ok) {
    // 토스 에러 code/message만 통과 (내부 정보 노출 방지)
    return { ok: false, status: res.status, code: data.code || 'CONFIRM_FAIL', message: data.message || '승인 실패' };
  }
  return { ok: true, data };
}

// 주문번호로 결제 조회 — 승인 응답 유실 후 재시도 복구용 (BUG 1 대응)
async function fetchPaymentByOrderId(orderId, secretKey) {
  const res = await fetch('https://api.tosspayments.com/v1/payments/orders/' + encodeURIComponent(orderId), {
    headers: { 'Authorization': 'Basic ' + btoa(secretKey + ':') }
  });
  if (!res.ok) return null;
  try { return await res.json(); } catch (e) { return null; }
}

// ---------- 핸들러 ----------

// POST /confirm { paymentKey, orderId, amount }
async function handleConfirm(body, env, cors) {
  const { paymentKey, orderId, amount } = body || {};
  if (typeof paymentKey !== 'string' || typeof orderId !== 'string' || typeof amount !== 'number') {
    return json({ ok: false, error: 'paymentKey, orderId, amount required' }, 400, cors);
  }

  // 1) orderId에서 플랜 파싱 + 서버 금액 검증 (클라이언트 금액 위조 차단)
  const m = ORDER_ID_RE.exec(orderId);
  if (!m) return json({ ok: false, error: 'Invalid orderId format' }, 400, cors);
  const planCode = m[1];
  const plan = PLANS[planCode];
  if (amount !== plan.amount) {
    return json({ ok: false, error: 'Amount mismatch' }, 400, cors);
  }

  // 2) 이미 승인된 주문이면 (새로고침·재시도) 토큰만 재발급 — 멱등 처리
  const existing = await env.LICENSES.get('order:' + orderId, 'json');
  if (existing && existing.status === 'DONE') {
    const token = await issueLicenseToken(existing, env.LICENSE_SIGNING_KEY);
    return json({ ok: true, token, plan: existing.plan, expiresAt: existing.expiresAt, replayed: true }, 200, cors);
  }

  // 3) 토스 승인 API 호출
  const result = await confirmWithToss({ paymentKey, orderId, amount }, env.TOSS_SECRET_KEY);
  let payment = result.ok ? result.data : null;

  // 3-1) 이미 승인된 결제 = 이전 시도의 응답이 유실된 재시도 (BUG 1 복구 경로).
  //      주문 조회로 상태·금액을 직접 검증한 뒤에만 정상 발급으로 전환.
  if (!payment && result.code === 'ALREADY_PROCESSED_PAYMENT') {
    const found = await fetchPaymentByOrderId(orderId, env.TOSS_SECRET_KEY);
    if (found && found.status === 'DONE' && found.totalAmount === plan.amount) {
      payment = found;
    }
  }
  if (!payment) {
    return json({ ok: false, code: result.code, message: result.message }, result.status || 500, cors);
  }

  // 4) 주문 기록 저장 → 라이선스 발급
  // approvedAt은 토스 승인 시각 기준 — 복구 재시도여도 이용 기간이 다시 시작되지 않게
  const approvedAt = Date.parse(payment.approvedAt) || Date.now();
  const expiresAt = approvedAt + plan.days * 86400000;
  const record = {
    orderId, paymentKey: payment.paymentKey || paymentKey, plan: planCode, amount,
    approvedAt, expiresAt, status: 'DONE',
    method: payment.method || '', receiptUrl: (payment.receipt && payment.receipt.url) || ''
  };
  await env.LICENSES.put('order:' + orderId, JSON.stringify(record));

  const token = await issueLicenseToken(record, env.LICENSE_SIGNING_KEY);
  return json({ ok: true, token, plan: planCode, expiresAt, receiptUrl: record.receiptUrl }, 200, cors);
}

// POST /verify { token } — 서명·만료·환불 회수 여부 확인
async function handleVerify(body, env, cors) {
  const payload = await parseLicenseToken(body && body.token, env.LICENSE_SIGNING_KEY);
  if (!payload) return json({ ok: true, active: false, reason: 'invalid' }, 200, cors);

  const now = Date.now();
  if (payload.exp <= now) return json({ ok: true, active: false, reason: 'expired' }, 200, cors);

  // 환불된 주문은 KV 기록의 status가 REFUNDED로 바뀜 (환불 절차는 설계 문서 참조)
  const record = await env.LICENSES.get('order:' + payload.oid, 'json');
  if (record && record.status !== 'DONE') {
    return json({ ok: true, active: false, reason: 'revoked' }, 200, cors);
  }

  return json({ ok: true, active: true, plan: payload.plan, expiresAt: payload.exp, serverNow: now }, 200, cors);
}

// POST /restore { orderId } — 주문번호(=라이선스 키)로 재발급. 랜덤 접미사라 추측 불가.
async function handleRestore(body, env, cors) {
  const orderId = body && body.orderId;
  if (typeof orderId !== 'string' || !ORDER_ID_RE.test(orderId.trim())) {
    return json({ ok: false, error: 'Invalid orderId' }, 400, cors);
  }
  const record = await env.LICENSES.get('order:' + orderId.trim(), 'json');
  if (!record || record.status !== 'DONE') {
    return json({ ok: false, error: 'Order not found' }, 404, cors);
  }
  if (record.expiresAt <= Date.now()) {
    return json({ ok: false, error: 'License expired', expiresAt: record.expiresAt }, 410, cors);
  }
  const token = await issueLicenseToken(record, env.LICENSE_SIGNING_KEY);
  return json({ ok: true, token, plan: record.plan, expiresAt: record.expiresAt }, 200, cors);
}

// ---------- 엔트리 ----------

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== 'POST') {
      return json({ ok: false, error: 'POST only' }, 405, cors);
    }
    if (!env.TOSS_SECRET_KEY || !env.LICENSE_SIGNING_KEY) {
      return json({ ok: false, error: 'Server keys not configured' }, 500, cors);
    }
    if (!env.LICENSES) {
      return json({ ok: false, error: 'KV not bound' }, 500, cors);
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ ok: false, error: 'Invalid JSON body' }, 400, cors);
    }

    const path = new URL(request.url).pathname;
    try {
      if (path === '/confirm') return await handleConfirm(body, env, cors);
      if (path === '/verify')  return await handleVerify(body, env, cors);
      if (path === '/restore') return await handleRestore(body, env, cors);
      return json({ ok: false, error: 'Not found' }, 404, cors);
    } catch (e) {
      console.error('[payment] unhandled:', e);
      return json({ ok: false, error: 'Internal error' }, 500, cors);
    }
  }
};
