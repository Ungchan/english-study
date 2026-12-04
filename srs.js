// 간격 반복 복습 일정.
// 버튼: again(다시) / hard(헷갈려요) / good(알아요) / easy(쉬워요)

const DAY = 24 * 60 * 60 * 1000;

export function newSrs() {
  return { due: new Date().toISOString(), interval: 0, ease: 2.5, reps: 0, lapses: 0, lastReviewed: null };
}

// 하루의 시작은 새벽 4시로 본다(밤늦게 복습해도 다음 날로 넘어가지 않게).
export function dayStart(d = new Date()) {
  const x = new Date(d);
  if (x.getHours() < 4) x.setDate(x.getDate() - 1);
  x.setHours(4, 0, 0, 0);
  return x;
}

export function grade(srs, answer) {
  const s = { ...srs };
  const now = new Date();
  if (answer === 'again') {
    s.reps = 0;
    s.interval = 0;
    s.lapses += 1;
    s.ease = Math.max(1.3, s.ease - 0.2);
    s.due = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
  } else {
    if (answer === 'hard') {
      s.interval = Math.max(1, Math.round(s.interval * 1.2));
      s.ease = Math.max(1.3, s.ease - 0.15);
    } else if (answer === 'good') {
      s.interval = s.reps === 0 ? 1 : s.reps === 1 ? 3 : Math.round(s.interval * s.ease);
    } else if (answer === 'easy') {
      s.interval = s.reps === 0 ? 3 : Math.round(Math.max(s.interval, 1) * s.ease * 1.3);
      s.ease += 0.15;
    }
    s.reps += 1;
    s.due = new Date(dayStart(now).getTime() + s.interval * DAY).toISOString();
  }
  s.lastReviewed = now.toISOString();
  return s;
}

// 오늘 복습할 카드: 지금 시각까지 기한이 된 카드 + 오늘 하루 안에 기한이 되는 카드
export function isDue(card, now = new Date()) {
  if (card.deleted || card.suspended) return false;
  const endOfToday = new Date(dayStart(now).getTime() + DAY);
  return new Date(card.srs.due) < endOfToday;
}

export function nextLabel(srs, answer) {
  const g = grade(srs, answer);
  if (answer === 'again') return '10분';
  if (g.interval <= 1) return '내일';
  if (g.interval < 30) return `${g.interval}일`;
  return `${Math.round(g.interval / 30)}달`;
}

// 같은 단어를 다시 찾으면 복습을 오늘로 앞당긴다.
export function pullForward(srs) {
  return { ...srs, due: new Date().toISOString(), interval: Math.min(srs.interval, 1) };
}
