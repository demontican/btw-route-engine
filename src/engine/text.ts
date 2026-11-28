/** 한국어 조사: 마지막 글자 받침에 따라 "은/는", "을/를", "이/가"를 고른다. */
export function josa(word: string, withBatchim: string, without: string): string {
  const last = word.trim().slice(-1);
  const code = last.charCodeAt(0);
  if (code >= 0xac00 && code <= 0xd7a3) return word + ((code - 0xac00) % 28 ? withBatchim : without);
  if (/[0-9]$/.test(last)) return word + ("013678".includes(last) ? withBatchim : without);
  return word + without;
}

export function won(n: number): string {
  return `${n.toLocaleString("ko-KR")}원`;
}
