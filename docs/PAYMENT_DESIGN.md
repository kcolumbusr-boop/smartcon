# SmartCon Pro 결제 설계 (초안 v1)

> 작성: 2026-08-26 · 상태: **클라이언트 병합 A~E 완료 (테스트 키 적용) — 워커 미배포** · 리뷰 1회 반영(BUG 1~3 수정, 아래 이력)
> 남은 것: wrangler 인증 → KV 생성 → 시크릿 2개 → 워커 배포 → index.html의 `PAY_WORKER_URL` 기입 → T1~T11
> 관련: 90일 수익화 계획 Phase 4 (Pro 과금, WAU 100+ 조건부)
> 코드 초안: [worker/payment.js](../worker/payment.js) · [worker/wrangler-payment.toml](../worker/wrangler-payment.toml) · [docs/payment-client.draft.js](payment-client.draft.js)

## 요약

정적 PWA(GitHub Pages)라 서버가 없으므로, 쿠팡 파트너스와 동일한 패턴으로
**Cloudflare Worker가 결제 서버 역할**을 한다. **국내 PG는 토스페이먼츠로 확정(2026-08-26)** —
일반 결제(결제창, SDK v2), 과금 모델은 **단건 이용권(30일 5,900원 / 365일 49,000원)**, 자동갱신 없음.
결제 승인 후 워커가 **HMAC 서명된 라이선스 토큰**을 발급하고, 앱은 토큰 만료일로 `isProActive()`를 판정한다.
글로벌 확장은 **토스 해외카드(G1) → Paddle MoR(G2)** 2단계 — 아래 "글로벌 확장" 섹션 참조.

## 결정사항

| # | 결정 | 채택안 | 대안 | 근거 |
|---|------|--------|------|------|
| D1 | 국내 PG사 | **토스페이먼츠 ✅ 확정 (2026-08-26)** | 포트원 (가입비 이슈 시 차선) | 사업자등록(124-50-58628)·통신판매업 신고 보유로 계약 가능. 국내 카드·간편결제 커버리지 최고, 문서 품질 우수, 테스트 키 즉시 발급. **가입비 확정: 총 330,000원**(가입비 22만 최초 1회 + 연관리비 11만/년, 세금계산서 발행) — 2026-08-26 신청 화면에서 확인. **라이브 계약 신청은 보류**(신청서 2026-09-25까지 유효), 테스트 키로 개발 완료 후 Pro 수요 확인 시점에 ①토스 직계약 33만 vs ②포트원 추천패키지(가입비 무료, 연동 코드 수정 필요) 재비교 후 결제 |
| D5 | 해외 PG (글로벌 확장) | **Paddle (MoR) — 방향 확정, 시기는 후속** | Lemon Squeezy, PayPal | 아래 "글로벌 확장" 섹션 참조. 한국 사업자를 해외 법인 없이 수용, 글로벌 세금(EU VAT 등) 대행 |
| D2 | 과금 모델 | **단건 이용권 (수동 갱신)** | 정기구독 (빌링키) | 빌링은 별도 계약·심사 + 갱신 스케줄러·해지 흐름 필요. v1은 단건으로 최소화, WAU 검증 후 v2에서 빌링 전환. **단, 기존 UI의 "자동 결제" 문구는 거짓이 되므로 수정 필수** (아래 법적 체크) |
| D3 | 라이선스 방식 | **HMAC 서명 토큰 + KV 주문 기록** | 계정 시스템 (로그인) | 앱에 로그인이 없음. 주문번호 = 복원 키로 계정 없이 기기 이전 지원. 환불 시 KV status 변경으로 회수 |
| D4 | 워커 구성 | **별도 워커 (smartcon-payment)** | 쿠팡 워커에 라우트 추가 | 시크릿·책임 분리. 결제 워커 장애가 쿠팡 링크에 전파되지 않음. 모듈화 원칙 |

## 결제 흐름

```
[앱] 💎 Pro 모달 → "바로 구매" 클릭
  └ genOrderId("SC-M30-…") → localStorage에 pending 저장
  └ 토스 SDK v2 requestPayment(CARD, 5900원, successUrl=앱URL?payment=success)
[토스 결제창] 카드 인증
  └ 성공 → 앱URL?payment=success&paymentKey=…&orderId=…&amount=5900 로 리다이렉트
[앱 재부팅] handlePaymentReturn()
  └ pending과 orderId·금액 대조 → POST 워커 /confirm
[워커 /confirm]
  ├ orderId에서 플랜 파싱 → 서버 금액표(PLANS)와 대조   ← 금액 위조 차단 (핵심)
  ├ KV에 기존 승인 있으면 토큰 재발급 (멱등 — 새로고침 안전)
  ├ 토스 /v1/payments/confirm 호출 (Basic base64(secretKey:), Idempotency-Key)
  └ KV 주문 저장 + HMAC 토큰 발급 {oid, plan, iat, exp}
[앱] applyLicense() → state.profile.__license 저장 → isProActive() = true
  └ 영수증 모달: 주문번호 = 복원 키 안내
```

복원: 프로필 → "구매 복원" → 주문번호 입력 → 워커 `/restore` → 토큰 재발급.
검증: 워커 `/verify` — 서명·만료·환불 회수 확인 (v1은 복원·디버깅용, 주기 재검증은 후속).

## index.html 통합 지점 (승인 후 작업)

병합할 코드 전문은 [payment-client.draft.js](payment-client.draft.js)에 있고, 지점은:

| 병합 | 위치 (현재 줄) | 내용 |
|------|---------------|------|
| A | PRO ENTITLEMENT 섹션 상단 (≈4440) | 결제 상수 + SDK 로더 + checkout/confirm/restore 함수 일체 |
| B | `isProActive()` (4463–4470) | `__license.exp` 검사 추가 (기존 isPro·trial 유지) |
| C | 부팅 시퀀스 (state 로드 직후) | `handlePaymentReturn()` 1줄 |
| D | `openProSubscribe()` (11166–11218) | 구매 버튼 추가 + **거짓 문구 2건 교체** + 환불 정책 1줄 |
| E | `renderProfile()` 배지 (9641–9656) | `__license` 배지 케이스 + "구매 복원" 버튼 |

예상 diff 규모: index.html 단일 파일 내 5개 지점, 신규 +약 250줄 / 수정 약 15줄.
`startProTrial`(11220)의 체험 로직은 그대로 두고, 체험 만료 후 업셀에서 구매 버튼으로 유도.

주의: `sw.js` 캐시가 `?payment=success` 쿼리 URL을 어떻게 다루는지 통합 시 확인
(쿼리 무시하고 앱 셸을 서빙해야 함 — 현재 fetch 핸들러 동작 검증 항목).

## 배포 절차 (통합 승인 후)

1. **토스페이먼츠 가입/심사** — [developers.tosspayments.com](https://developers.tosspayments.com)
   - 준비물: 사업자등록번호 124-50-58628, 통신판매업 제2012-경기오산-0055호, 정산 계좌
   - 테스트 키(test_ck_/test_sk_)는 가입 즉시 무료, 라이브 키는 계약(가입비 33만 결제)+심사 후
   - 계약 신청서 작성 완료 상태(2026-08-26): 일반결제 카드+간편결제 전체, 에스크로·가상계좌·계좌이체
     ·부가결제 제외, 플랫폼 아니요, 환금성 아니요, 가격대 10만원 미만, 서비스 기간 12개월.
     **가입비 결제만 보류** — 2026-09-25까지 결제하면 심사 시작
2. **KV 생성**: `wrangler kv namespace create LICENSES` → wrangler-payment.toml에 id 기입
3. **시크릿 설정**:
   ```
   wrangler secret put TOSS_SECRET_KEY --config wrangler-payment.toml
   wrangler secret put LICENSE_SIGNING_KEY --config wrangler-payment.toml   # openssl rand -hex 32
   ```
4. **배포**: `wrangler deploy --config wrangler-payment.toml` → URL을 `PAY_WORKER_URL`에 기입
5. index.html 병합(A–E) → 커밋 → GitHub Pages 반영
6. 테스트 키로 E2E 검증 (아래) → 통과 시 라이브 키 교체

## 테스트 계획 (증거 기반 완료 조건)

| # | 시나리오 | 통과 기준 |
|---|---------|----------|
| T1 | 정상 결제 (테스트 카드) | 결제창 → 리다이렉트 → `/confirm` 200 → PRO 배지 + 만료일 표시 |
| T2 | **금액 위조**: /confirm에 amount 100 전송 | 400 "Amount mismatch", 토스 승인 호출 안 됨 |
| T3 | orderId 위조 (형식 불일치) | 400 "Invalid orderId format" |
| T4 | 성공 URL 새로고침 (재승인 시도) | `replayed: true`로 토큰 재발급, 이중 결제 없음 |
| T5 | 결제창 닫기 (취소) | pending 정리, 앱 상태 무변화 |
| T6 | 복원: 새 시크릿창에서 주문번호 입력 | PRO 활성화 |
| T7 | 존재하지 않는 주문번호 복원 | 404, PRO 비활성 유지 |
| T8 | 토큰 변조 (localStorage에서 exp 수정) | `/verify` active:false — 단 v1 클라이언트는 로컬 exp만 보므로 한계 명시 ↓ |
| T9 | 환불 시뮬레이션: KV status=REFUNDED 후 /verify | active:false, reason:"revoked" |
| T10 | **승인 응답 유실 복구**: /confirm 성공 후 응답 차단(네트워크 끊기) → 앱 재시작 | 부팅 시 자동 재시도 → 워커가 `ALREADY_PROCESSED_PAYMENT`를 주문 조회로 복구 → 라이선스 발급, 이용 시작일은 최초 승인 시각 유지 |
| T11 | **체험 재사용 차단**: 체험 만료 후 체험 버튼 재클릭 | "이미 무료 체험을 사용했어요" 토스트, `__trialUsed` 유지, 체험 미시작 |

### 테스트 실행 결과 (2026-08-26, 테스트 키 · localhost:8765)

- ✅ T1 — 샌드박스 E2E 완주: 결제창 → 승인 → KV 기록 → 라이선스 발급 → PRO 활성화 모달
  (주문 SC-M30-mt9japq2-6FULVpvb, 만료 2026-09-25 = 승인+30일 정확)
- ✅ T2 400 Amount mismatch · ✅ T3 400 Invalid orderId · ✅ T4 replay 멱등 재발급 ·
  ✅ T6 복원 성공(KV 실재 재조회) · ✅ T7 404 · ✅ T8 invalid 판정 · ✅ T11 (브라우저 패널 검증)
- 시크릿 유효성: 가짜 paymentKey에 토스가 `NOT_FOUND_PAYMENT_SESSION` 반환 → 인증 왕복 확인
- ⏳ 미실행: T5(결제창 취소 pending 정리), T9(환불 revoke — KV status 수동 변경 필요), T10 클라 부팅 재시도 실측
- 테스트 중 발견·수정: ① CSP script-src가 토스 SDK 차단("결제 모듈 실패"의 근본 원인) → 토스 도메인 3종 허용
  ② tryStartTrial 프로필 null 가드 ③ 샌드박스 토글(`?paysandbox=1`, 테스트 키 전용) 추가

## 보안 체크리스트

- [x] 금액 검증은 서버(PLANS 정본) — 클라이언트 금액 불신 (payment.js:141)
- [x] 시크릿 키는 워커 env에만 존재, 클라이언트에는 공개용 클라이언트 키만
- [x] 승인 API에 Idempotency-Key(UUID v4) — 재시도 이중 승인 방지
- [x] CORS 앱 origin 화이트리스트 (쿠팡 워커와 동일 정책)
- [x] 토스 에러 응답은 code/message만 통과 (내부 정보 비노출)
- [ ] **알려진 한계 (v1 수용)**: 라이선스가 localStorage에 있어 클라이언트 변조로 Pro 게이트 우회 가능.
  현재도 `isPro` 플래그 직접 수정으로 뚫리는 구조라 보안 수준 동일. 실질 방어는 서버 자원이 걸리는
  기능(추후 운영자 키 프록시)에서 워커가 토큰을 서버 검증할 때 확보됨 — v2 항목
- [ ] Cloudflare Pages 이전(Phase 2) 시 ALLOWED_ORIGINS에 새 도메인 추가 필요 (워커 2개 모두)

## 법적 체크리스트 (전자상거래법)

- [ ] **거짓 표시 수정 필수**: "결제는 앱스토어·구글플레이 계정에 청구됩니다"(index.html:11213) — PWA 직접 결제이므로 삭제
- [ ] **거짓 표시 수정 필수**: "체험 종료 24시간 내 자동 결제됩니다"(index.html:11203) — 자동 결제 기능이 없으므로 수정 (단건 모델에서는 허위·기만 표시)
- [ ] 청약철회(환불) 정책 결제 화면에 표시 — 초안: "구매 후 7일 이내·미사용 시 전액 환불" (콘텐츠 이용권은 사용 개시 시 철회 제한 가능 — 표시해야 유효)
- [x] 판매자 정보(상호·사업자번호·통신판매업 신고번호)는 앱에 이미 표시됨
- [ ] 환불 처리 절차 문서화: 토스 개발자센터에서 결제 취소 → KV 주문 status를 REFUNDED로 수동 변경 (`wrangler kv key put` 또는 대시보드) → 다음 /verify에서 회수

## 글로벌 확장 (해외 결제) — 방향 확정, 시기 미정

핵심 설계 원칙: **라이선스 토큰 계층은 PG 중립**이다. 어느 PG로 결제하든 최종적으로
워커의 `issueLicenseToken()`이 같은 형식의 토큰을 발급하므로, 해외 PG를 붙여도
클라이언트의 `isProActive()`·복원·검증 로직은 그대로 재사용된다.

### 단계별 계획

| 단계 | 시점 | 방법 | 작업 규모 |
|------|------|------|----------|
| G1 | 해외 사용자 소수 유입 시 | **토스페이먼츠 그대로 + 해외카드 허용** — `requestPayment`에 `useInternationalCardOnly` 옵션의 다국어 결제창 (Visa·MC·JCB·UnionPay·AMEX, KRW 결제) | 클라이언트 수 줄 — 워커 무변경 |
| G2 | 영어 UI + 본격 글로벌 마케팅 시 | **Paddle (Merchant of Record)** — USD 가격표, 글로벌 세금(EU VAT·미국 판매세) 계산·징수·납부 대행, 구독 관리 내장 | 워커에 `/paddle-webhook` 라우트 추가 (결제 완료 이벤트 → 서명 검증 → 동일 라이선스 토큰 발급), Paddle Checkout 연동 |

### G2에서 Paddle을 추천하는 이유

- **한국 사업자를 해외 법인 없이 수용** — 별도 설립 절차 없이 계약 가능, 2025-11 업데이트로 한국 결제수단도 추가됨
- **MoR이라 세금 책임이 Paddle에 있음** — 국가별 부가세 등록·신고를 1인 운영자가 직접 할 수 없다는 점이 결정적. 수수료(약 5% + 건당)는 세무 대행 비용으로 보면 저렴
- SaaS/디지털 상품 특화 — 이용권·구독 모델과 정확히 일치

### 대안 비교

| 대안 | 평가 |
|------|------|
| Lemon Squeezy | 같은 MoR, 더 단순. Stripe에 인수됨 — 소규모엔 편하지만 플랫폼 방향성 불확실성 존재. Paddle 심사 탈락 시 차선 |
| PayPal | 도달 범위 최광. 단, MoR이 아니라 국가별 세금 처리가 본인 책임 — 1인 운영에 부적합. G1 보조 수단으로만 고려 |
| Stripe 직계약 | 한국 가맹점 미지원 — 해외 법인 설립 전까지 배제 |

### 글로벌 전환 시 준비 항목 (G2 진입 조건)

- [ ] 영어 UI 완성도 (i18n `en` 사전은 이미 존재 — 결제 문구 추가 필요)
- [ ] USD 가격 책정 (예: $4.99/30일, $39.99/365일 — 환율 아닌 시장가 기준)
- [ ] Paddle 계정 심사 (웹사이트·환불정책 영문 페이지 요구됨)
- [ ] 워커 `/paddle-webhook` + Paddle 서명 검증 구현
- [ ] 개인정보처리방침 영문판 (이미 앱 내 국문 존재 — 번역)

## 리뷰 반영 이력 (2026-08-26, 사용자 승인 후 수정 완료)

| # | 문제 | 수정 내용 | 위치 |
|---|------|----------|------|
| BUG 1 | 승인 응답 유실 시 "결제됐는데 이용권 없음" 영구 미아 | ① 워커: `ALREADY_PROCESSED_PAYMENT` 수신 시 토스 주문 조회(`GET /v1/payments/orders/{orderId}`)로 상태·금액 검증 후 정상 발급, 이용 시작일은 최초 승인 시각(`payment.approvedAt`) 유지 ② 클라이언트: success 파라미터 감지 즉시 paymentKey 포함 job을 localStorage 저장 → URL 정리 → 부팅 시 미완 job 자동 재시도(최대 15회, 확정 거절은 즉시 종료+주문번호 안내) | worker/payment.js `fetchPaymentByOrderId`·`handleConfirm` 3-1 / payment-client.draft.js `confirmPending`·`handlePaymentReturn` |
| BUG 2 | 무료 체험 무한 재사용 (기존 코드) | `tryStartTrial()` 헬퍼 신설 — 영구 마커 `__trialUsed`(cleanupExpiredTrial이 지우지 않음)로 1회 제한, 체험 진입점 3곳 전부 헬퍼 경유로 교체. **✅ index.html에 즉시 적용됨 (병합 A~E와 무관하게 이미 라이브 코드에 반영)** | index.html `tryStartTrial` + 음성기록·음성장보기 업셀 콜백·`startProTrial` |
| BUG 3 | 환불 후에도 로컬 Pro 유지 | `verifyLicenseOnline()` 신설 — 부팅 시 일 1회 `/verify` 호출, `revoked`일 때만 라이선스 해제(오프라인·통신 실패·invalid는 해제하지 않음 — 오탐 보호). v2 → **v1 범위로 승격** | payment-client.draft.js `verifyLicenseOnline` + 병합 C |
| BUG 4 (2026-12-23) | 결제됐는데 이용권이 사라지는 경로가 더 있었음 — 서버 5xx·일시 오류를 확정 거절로 처리, 15회 실행 후 기록 삭제, 재구매·실패 복귀 시 이전 기록 덮어쓰기, KV 저장 실패 시 발급 중단, KV 기록 없으면 복원 불가 | ① 워커: 승인 실패 시 항상 토스 주문 조회로 실제 결제 여부 확인, 응답에 `retryable` 추가, KV 저장 실패해도 발급, `/restore`는 기록이 없으면 토스 조회로 복구 ② 앱: 서버가 확정 거절하기 전에는 기록 유지, 같은 화면에서 2회 자동 재시도, 미확인 결제가 있으면 새 결제창 차단, 주문번호를 모달로 표시, 이용권 사본(`smartcon_license`)을 따로 보관해 다른 탭·저장 공간 부족에도 복구 ③ 환불(REFUNDED) 기록은 `/confirm` 재호출로 되살아나지 않음. **워커를 먼저 배포한 뒤 앱을 배포할 것** (앱이 `retryable`에 의존) | worker/payment.js `isRetryable`·`recordPaidOrder` / index.html `confirmPending`·`readPaidPending`·`showPaymentIssue` / 시험: `node --test worker/payment.test.mjs` |

검증 증거: worker(ESM)·클라이언트 초안 `node --check` 통과, index.html 인라인 스크립트 `vm.Script` 파싱 통과, `tryStartTrial` 정의 1 + 호출 3 확인.

리뷰에서 나온 LOW 권고 중 미적용(의도적 보류): `restorePurchase`의 `prompt()` → 모달 전환(통합 시 처리),
/restore WAF 레이트리밋(배포 시 대시보드 설정), 체험 중 구매 시 잔여 체험일 가산(v2).

**이용 중 재구매 = 연장 (2026-12-23 해결)**: 앱이 결제 요청의 `metadata.prevOrderId`로 지금 이용권의 주문번호를 보내고,
워커가 그 주문의 기록(없으면 토스 조회)을 확인해 `max(승인 시각, 이전 만료일) + 일수`로 발급한다. 이전 주문이 환불·만료·미결제면
산 날부터 계산하고, 확인 자체가 실패하면 짧게 발급하지 않고 재시도(500)한다. 합산된 기간은 **가장 최근 주문번호**에만 들어 있다.

## 운영 수칙

- **가격 변경은 반드시 두 곳 동시에**: 워커 `PLANS`(worker/payment.js)와 클라이언트 `PRICING`(index.html) — 한쪽만 바꾸면 모든 결제가 "Amount mismatch"로 실패한다. 같은 커밋으로 묶고, 워커 배포 → 클라이언트 배포 순서로 진행
- **무료 사진 분석 한도는 결제 키에 연동**: `FREE_DAILY_PHOTO_LIMIT` = 테스트 키 5회 / 라이브 키 1회 자동 전환 (2026-08-26 사용자 결정 — 무료 5회는 구매 동기를 없앰). 라이브 키 교체만 하면 한도·플랜 카드·약관 표기가 함께 1회로 바뀜
- **판매 여부도 결제 키에 연동 (2026-12-23)**: `purchaseOpen()` = 테스트 키면 손님용 주소에서 구매 버튼·결제창을 닫고 7일 체험만 남긴다. **라이브 키로 바꿔 배포하는 순간 판매가 자동으로 열리므로** 환불 연습과 약관 검토를 끝낸 뒤 바꾼다. localhost·127.0.0.1 은 결제 시험을 위해 항상 열림 (테스트 사이트에서는 테스트 결제 불가). 이미 낸 결제의 확인과 구매 복원은 닫혀 있어도 동작
- 환불 절차: 토스 개발자센터에서 결제 취소 → KV `order:<orderId>`의 status를 `REFUNDED`로 변경 → 사용자 앱이 다음 부팅(최대 1일 내) `/verify`에서 자동 회수
- **환불 전 연장 구매 확인**: 이미 연장에 쓰인 주문을 환불해도 뒤 주문에 더해진 기간은 자동으로 줄지 않는다. 뒤 주문이 있으면(그 주문의 `expiresAt` − 일수 = 환불할 주문의 `expiresAt`) 가장 최근 주문부터 환불한다. 최근 주문만 환불한 고객은 이전 주문번호로 복원하면 남은 기간을 계속 쓸 수 있다
- **복원 횟수 제한 (2026-12-23)**: 주문번호 하나당 30일에 5번(`RESTORE_LIMIT`, 앱 문구는 `RESTORE_RULE` — 두 곳을 함께 변경). 시각 목록을 KV `restores:<orderId>`에 저장하고 30일이 지나면 자동으로 풀린다. `/confirm` 재발급은 결제한 사람만 아는 `paymentKey`가 맞아야 하므로 우회할 수 없다
  - 고객 문의로 풀어 줄 때: `wrangler kv key delete "restores:<주문번호>" --binding LICENSES --remote --config wrangler-payment.toml`
  - 한계: KV는 다른 지역에 1분 이상 늦게 반영될 수 있어 거의 동시에 여러 곳에서 복원하면 5번을 조금 넘을 수 있다. 로그인이 없어 기기를 구분하지는 못한다
- **주문 기록 보관 기간**: 개인정보처리방침 제4조 ③에서 5년 보관 뒤 파기를 약속함 — KV `order:` 기록에는 자동 삭제가 없으므로 5년이 지난 기록은 직접 지운다. 서버에 저장하는 항목(`recordPaidOrder`)을 바꾸면 방침 제2조 ④도 함께 고친다
- **라이브 키 전환 시** KV의 테스트 주문 기록을 정리한다 — 남아 있으면 무료 테스트 이용권의 기간 뒤에 실제 구매가 이어 붙는다

## 미결·후속 (v2)

- 정기구독(빌링키) 전환 — 단건 이용권 재구매율 확인 후 (글로벌 G2로 가면 Paddle 구독이 이를 대체할 수도 있음 — 중복 투자 주의)
- 만료 임박 알림(D-3) — 기존 알림 시스템에 연결
- 웹훅(결제 취소 자동 회수) — 수동 환불 빈도가 늘면 도입
- 글로벌 G1/G2 실행 — 위 "글로벌 확장" 섹션의 진입 조건 충족 시
- (참고) 쿠팡 파트너스 워커 배포는 **홍보 후 제휴 승인 시점으로 보류** (2026-08-26 결정) — 결제 워커
  배포와 완전 독립이므로 Pro 결제 진행에 영향 없음. Cloudflare 계정 인증(wrangler login)은 결제 워커
  배포 때 수행
