// ==================================================================
// SmartCon — Pro 결제 클라이언트 초안 (index.html 병합용 · 아직 미통합)
// ------------------------------------------------------------------
// 이 파일은 실행되지 않습니다. 사용자 승인 후 index.html의 지정 위치에
// 병합하는 "코딩 준비" 초안입니다. 병합 지점은 docs/PAYMENT_DESIGN.md 참조.
//
// 의존: 기존 index.html의 state / save() / showToast() / openModal() /
//       closeModal() / escapeHtml() / PRICING / isProActive()
// ==================================================================

// ============== [병합 A] PRO ENTITLEMENT 섹션(≈4440줄) 상단에 추가 ==============

// 결제 워커 설정 — 배포 후 실제 URL로 교체 (쿠팡 워커와 달리 고정 상수: 운영자가 하나만 운영)
const PAY_WORKER_URL = 'https://smartcon-payment.<계정서브도메인>.workers.dev';  // TODO: 배포 후 교체
const TOSS_CLIENT_KEY = 'test_ck_XXXXXXXXXXXXXXXX';                             // TODO: 라이브 전환 시 live_ck_로 교체 (클라이언트 키는 공개용이라 하드코딩 OK)

// PRICING(기존 11150줄)의 cycle → 워커 PLANS 코드 매핑
const PAY_PLAN_CODE = { monthly: 'M30', yearly: 'Y365' };

// 토스 규격 orderId: SC-{plan}-{time36}-{rand} · worker/payment.js의 ORDER_ID_RE와 일치해야 함
function genOrderId(planCode) {
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map(b => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[b % 62]).join('');
  return `SC-${planCode}-${Date.now().toString(36)}-${rand}`;
}

// 토스 SDK v2 지연 로드 — 결제 시도 시에만 로드해서 앱 초기 로딩 무게 유지
let __tossSdkPromise = null;
function loadTossSdk() {
  if (window.TossPayments) return Promise.resolve();
  if (__tossSdkPromise) return __tossSdkPromise;
  __tossSdkPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://js.tosspayments.com/v2/standard';
    s.onload = () => resolve();
    s.onerror = () => { __tossSdkPromise = null; reject(new Error('SDK load fail')); };
    document.head.appendChild(s);
  });
  return __tossSdkPromise;
}

// 결제창 열기 — openProSubscribe 모달의 "이용권 구매" 버튼에서 호출
async function startProCheckout(cycle) {
  const planCode = PAY_PLAN_CODE[cycle];
  const p = PRICING[cycle];
  if (!planCode || !p) { showToast('알 수 없는 플랜입니다'); return; }

  try {
    await loadTossSdk();
  } catch (e) {
    showToast('결제 모듈 로드 실패 — 네트워크 확인 후 다시 시도하세요');
    return;
  }

  const orderId = genOrderId(planCode);
  // 리다이렉트로 페이지가 새로 뜨므로, 돌아왔을 때 대조할 주문 정보를 localStorage에 보관
  localStorage.setItem('__pendingPayment', JSON.stringify({
    orderId, cycle, amount: p.price, ts: Date.now()
  }));

  const base = location.origin + location.pathname;  // https://.../smartcon/
  const payment = TossPayments(TOSS_CLIENT_KEY).payment({ customerKey: TossPayments.ANONYMOUS });
  try {
    await payment.requestPayment({
      method: 'CARD',
      amount: { currency: 'KRW', value: p.price },
      orderId,
      orderName: cycle === 'monthly' ? 'SmartCon Pro 30일 이용권' : 'SmartCon Pro 365일 이용권',
      successUrl: base + '?payment=success',
      failUrl: base + '?payment=fail',
      card: { useEscrow: false, flowMode: 'DEFAULT', useCardPoint: false, useAppCardOnly: false }
    });
  } catch (e) {
    // 사용자가 결제창을 닫은 경우 등 — 조용히 정리
    localStorage.removeItem('__pendingPayment');
    if (e && e.code !== 'USER_CANCEL') showToast('결제 요청 실패: ' + (e.message || '알 수 없는 오류'));
  }
}

// 라이선스 적용 — confirm/restore 성공 응답 공용. orderId는 호출부가 이미 알고 있는 값
function applyLicense(res, orderId) {
  state.profile.__license = {
    token: res.token, plan: res.plan, exp: res.expiresAt, oid: orderId
  };
  // 이용권이 곧 Pro — trial 흔적 정리
  state.profile.__proTrial = false;
  delete state.profile.__trialStart;
  delete state.profile.__trialCycle;
  save();
}

// 승인 확정 시도 — 성공 리다이렉트 직후와 부팅 자동 재시도가 공용 (BUG 1: 응답 유실 자가치유)
// job = { orderId, paymentKey, amount, attempts, ts }
async function confirmPending(job) {
  try {
    const res = await fetch(PAY_WORKER_URL + '/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paymentKey: job.paymentKey, orderId: job.orderId, amount: job.amount })
    });
    const data = await res.json();
    if (data.ok) {
      localStorage.removeItem('__pendingPayment');
      applyLicense(data, job.orderId);
      showPurchaseReceipt(job.orderId, data);   // 주문번호 = 복원용 라이선스 키 안내
      return;
    }
    // 응답은 받았으나 확정 거절 — 재시도해도 같은 결과이므로 종료. 주문번호는 CS 대비 안내
    localStorage.removeItem('__pendingPayment');
    showToast('❌ 승인 실패: ' + (data.message || data.error || '알 수 없는 오류') +
              '\n주문번호를 보관하세요: ' + job.orderId);
  } catch (e) {
    // 통신 실패 — 결제는 됐을 수 있으므로 job 유지, 다음 부팅에서 자동 재시도 (워커 멱등이라 안전)
    job.attempts = (job.attempts || 0) + 1;
    if (job.attempts >= 15) {
      localStorage.removeItem('__pendingPayment');
      showToast('⚠️ 승인 복구 실패 — 주문번호를 보관 후 문의해주세요: ' + job.orderId);
      return;
    }
    localStorage.setItem('__pendingPayment', JSON.stringify(job));
    showToast('⚠️ 승인 통신 실패 — 네트워크 연결 후 앱을 다시 열면 자동 재시도됩니다.');
  }
}

// 결제 리다이렉트 복귀 처리 — 앱 부팅 시(state load 직후) 1회 호출
async function handlePaymentReturn() {
  const params = new URLSearchParams(location.search);
  const flag = params.get('payment');
  let pending = null;
  try { pending = JSON.parse(localStorage.getItem('__pendingPayment') || 'null'); } catch (e) {}

  if (!flag) {
    // 쿼리 없음 — 이전 세션에서 승인이 끊긴 작업이 있으면 자동 복구 (BUG 1)
    // paymentKey가 있다 = 성공 리다이렉트까지는 왔다는 증거. 없으면 결제창 이탈이므로 무시
    if (pending && pending.paymentKey) await confirmPending(pending);
    return;
  }

  const cleanUrl = location.origin + location.pathname;

  if (flag === 'fail') {
    history.replaceState(null, '', cleanUrl);
    localStorage.removeItem('__pendingPayment');
    const msg = params.get('message') || '결제가 취소되었거나 실패했습니다';
    showToast('❌ ' + msg);
    return;
  }
  if (flag !== 'success') { history.replaceState(null, '', cleanUrl); return; }

  const paymentKey = params.get('paymentKey');
  const orderId = params.get('orderId');
  const amount = Number(params.get('amount'));

  // 요청했던 주문과 대조 — orderId·금액이 다르면 승인 중단 (변조·혼선 방지)
  if (!paymentKey || !orderId || !amount ||
      (pending && (pending.orderId !== orderId || pending.amount !== amount))) {
    history.replaceState(null, '', cleanUrl);
    localStorage.removeItem('__pendingPayment');
    showToast('⚠️ 결제 정보가 일치하지 않습니다. 카드 청구 여부를 확인해주세요.');
    return;
  }

  // 승인에 필요한 전부(paymentKey 포함)를 URL 정리 전에 저장 —
  // 새로고침·SW 자동 리로드로 승인이 끊겨도 부팅 재시도로 이어짐 (BUG 1)
  const job = { orderId, paymentKey, amount, attempts: 0, ts: Date.now() };
  localStorage.setItem('__pendingPayment', JSON.stringify(job));
  history.replaceState(null, '', cleanUrl);

  showToast('💳 결제 승인 중...');
  await confirmPending(job);
}

// 부팅 시 라이선스 온라인 재검증 (일 1회) — 환불 회수 실효성 확보 (BUG 3)
// 통신 실패·오프라인이면 아무것도 안 함 (선의의 사용자 보호). revoked일 때만 해제.
async function verifyLicenseOnline() {
  const lic = state.profile && state.profile.__license;
  if (!lic || !navigator.onLine) return;
  const last = Number(localStorage.getItem('__licVerifiedAt') || 0);
  if (Date.now() - last < 86400000) return;
  try {
    const res = await fetch(PAY_WORKER_URL + '/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: lic.token })
    });
    const data = await res.json();
    if (data.ok) {
      localStorage.setItem('__licVerifiedAt', String(Date.now()));
      if (data.active === false && data.reason === 'revoked') {
        delete state.profile.__license;   // 환불된 이용권 회수
        save();
        showToast('환불 처리된 이용권입니다 — Pro가 해제되었습니다');
      }
      // reason 'expired'는 로컬 exp 검사로 이미 처리됨. 'invalid'는 서명키 교체 등
      // 서버 사정일 수 있어 자동 해제하지 않음 (오탐으로 정당 사용자를 죽이지 않기)
    }
  } catch (e) { /* 오프라인·일시 장애 — 다음 부팅에 재시도 */ }
}

// 구매 완료 안내 모달 — 주문번호 보관 안내 (기기 변경 시 복원 키)
function showPurchaseReceipt(orderId, data) {
  const until = new Date(data.expiresAt).toLocaleDateString('ko-KR');
  const m = document.getElementById('modalContent');
  m.innerHTML = `
    <div class="modal-handle"></div>
    <div style="text-align:center; margin-bottom:16px;">
      <div style="font-size:48px;">🎉</div>
      <div style="font-size:20px; font-weight:900; margin-top:8px;">Pro 이용권 활성화!</div>
      <div style="color:var(--muted); font-size:13px; margin-top:4px;">${until}까지 모든 Pro 기능을 사용할 수 있어요</div>
    </div>
    <div style="background:rgba(0,0,0,.25); border:1px solid rgba(255,255,255,.08); border-radius:12px; padding:14px; margin-bottom:14px;">
      <div style="font-size:12px; color:var(--accent); font-weight:700; margin-bottom:6px;">🔑 주문번호 (복원 키)</div>
      <div style="font-family:monospace; font-size:12px; word-break:break-all; color:var(--text);">${escapeHtml(orderId)}</div>
      <div style="font-size:11px; color:var(--muted); margin-top:8px; line-height:1.5;">
        기기를 바꾸거나 앱을 재설치하면 프로필 → "구매 복원"에 이 번호를 입력하세요.
        ${data.receiptUrl ? `<br><a href="${escapeHtml(data.receiptUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">영수증 보기 →</a>` : ''}
      </div>
    </div>
    <button class="btn btn-primary" onclick="closeModal(); renderScreen('profile');">확인</button>
  `;
  openModal();
}

// 구매 복원 — 프로필 화면 버튼에서 호출
async function restorePurchase() {
  const orderId = prompt('구매 시 받은 주문번호를 입력하세요\n(예: SC-M30-xxxxx-xxxxxxxx)');
  if (!orderId) return;
  try {
    const res = await fetch(PAY_WORKER_URL + '/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: orderId.trim() })
    });
    const data = await res.json();
    if (!data.ok) {
      showToast('❌ 복원 실패: ' + (data.error === 'Order not found' ? '주문을 찾을 수 없습니다' :
                 data.error === 'License expired' ? '만료된 이용권입니다' : data.error));
      return;
    }
    applyLicense(data, orderId.trim());
    showToast('✅ Pro 이용권이 복원되었습니다');
    renderScreen('profile');
  } catch (e) {
    showToast('⚠️ 복원 통신 실패 — 네트워크를 확인하세요');
  }
}

// ============== [병합 B] isProActive() 교체 (기존 4463~4470줄) ==============
// 기존 isPro(수동 플래그)·trial 로직은 유지하고 __license 검사만 추가.

function isProActive() {
  if (!state.profile) return false;
  if (state.profile.isPro) return true;                      // 수동/레거시 플래그 (하위 호환)
  const lic = state.profile.__license;
  if (lic && lic.exp > Date.now()) return true;              // 유료 이용권
  if (state.profile.__proTrial && trialDaysLeft() > 0) return true;
  cleanupExpiredTrial();
  return false;
}

// ============== [병합 C] 앱 부팅 시퀀스에 2줄 추가 ==============
// state 로드 완료 직후 (렌더 이전이 이상적):
//   handlePaymentReturn();     // 결제 복귀 + 승인 유실 자동 복구 (BUG 1)
//   verifyLicenseOnline();     // 환불 회수 반영, 일 1회 (BUG 3)

// ============== [병합 D] openProSubscribe 모달 수정 (기존 11166~11218줄) ==============
// 1) "🎁 7일 무료로 시작하기" 버튼 아래에 구매 버튼 추가:
//    <button class="btn btn-primary" onclick="closeModal(); startProCheckout('${cycle}')">
//      💳 바로 구매하기 (${p.price.toLocaleString()}원)
//    </button>
// 2) 거짓 문구 2건 교체 (전자상거래법 표시 정확성):
//    - "결제는 앱스토어·구글플레이 계정에 청구됩니다." (11213줄)
//        → "토스페이먼츠를 통해 안전하게 결제됩니다."
//    - "체험 종료 24시간 내 자동 결제됩니다." (11203줄)
//        → "체험은 자동 결제되지 않습니다. 계속 쓰려면 이용권을 구매하세요."
// 3) 환불 정책 1줄 추가:
//    "구매 후 7일 이내·미사용 시 전액 환불 (프로필 → 문의)"

// ============== [병합 E] 프로필 화면에 복원 버튼 (renderProfile 근처) ==============
// Pro 배지 영역(기존 9641~9656줄) 아래 어딘가:
//   <button class="btn btn-ghost" onclick="restorePurchase()">🔑 구매 복원</button>
// 배지 로직에 __license 케이스 추가:
//   else if (lic && lic.exp > Date.now()) → 'PRO' 배지 + 만료일 표시
