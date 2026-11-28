/**
 * F6 소진 불가 처리. 일정에 끼울 수 없는 교환권은 아래 순서로 판단하고, 앞 선택지가 안 될 때만 다음으로 넘어간다.
 * 1 유효기간 연장(상품 그대로) → 2 쇼핑 포인트 전환(100%) → 3 현금 환불(5만 원 이하 90%, 초과 95%).
 * 환불 비율은 신유형 상품권 표준약관(2025.9 개정), 포인트 전환은 카카오 선물하기 정책(2024.9 시행) 기준.
 */
import type { NormalizedGift, Settlement, SettleOption } from "./types.js";
import { josa, won } from "./text.js";

export const REFUND_THRESHOLD = 50_000;

export function refundRate(amount: number): number {
  return amount > REFUND_THRESHOLD ? 0.95 : 0.9;
}

export function settleUnusable(gifts: NormalizedGift[]): Settlement[] {
  return gifts.map((g) => {
    const rate = refundRate(g.amount);
    const refund = Math.floor(g.amount * rate);
    const options: Settlement["options"] = [
      {
        option: "extend",
        available: !g.expired && g.extensionsLeft > 0,
        value: g.amount,
        note: g.expired
          ? "이미 만료되어 연장할 수 없음"
          : g.extensionsLeft > 0
            ? `연장 가능 ${g.extensionsLeft}회 남음. 다음 계획에 다시 넣음`
            : "남은 연장 횟수 없음"
      },
      {
        option: "point",
        available: g.pointEligible,
        value: g.amount,
        note: g.pointEligible ? "쇼핑 포인트로 금액의 100% 환불" : "포인트 전환 대상 아님"
      },
      {
        option: "refund",
        available: true,
        value: refund,
        note: `금액의 ${Math.round(rate * 100)}% 환불 (수수료 ${won(g.amount - refund)})`
      }
    ];
    const best = options.find((o) => o.available)!;
    const head = g.expired ? `${josa(g.product, "은", "는")} 이미 만료됐어요.` : `${josa(g.product, "은", "는")} 이번 동선에 넣기 어려워요.`;
    const messages: Record<SettleOption, string> = {
      extend: `${head} 유효기간을 연장하면 다음 계획에 다시 넣을 수 있어요.`,
      point: `${head} 쇼핑 포인트로 전환하면 ${won(g.amount)}을 그대로 돌려받아요.`,
      refund: `${head} 지금 환불하면 ${won(refund)}을 돌려받아요.`
    };
    return {
      giftId: g.id,
      product: g.product,
      amount: g.amount,
      expired: g.expired,
      recommended: best.option,
      recommendedValue: best.value,
      loss: g.amount - best.value,
      options,
      message: messages[best.option]
    };
  });
}
