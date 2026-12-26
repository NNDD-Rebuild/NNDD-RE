import { ScheduleTargetType, type Schedule } from '../types/download';

/** 入力の前後の空白を除き、投稿者ページの URL はユーザーIDにそろえる */
export function normalizeSchedule(s: Schedule): Schedule {
  let targetId = (s.targetId ?? '').trim();
  if (s.targetType === ScheduleTargetType.FOLLOW_USER) {
    targetId = targetId.match(/\/user\/(\d+)/)?.[1] ?? targetId;
  }
  return { ...s, name: s.name.trim(), targetId };
}

/** 保存しても実行できないスケジュールなら理由を返す。問題なければ null (normalizeSchedule 済みの値を渡す) */
export function validateSchedule(s: Schedule): string | null {
  switch (s.targetType) {
    case ScheduleTargetType.SERIES:
      if (!/^\d+$|series\/\d+/.test(s.targetId)) return 'シリーズIDかシリーズのURLを入力してください';
      break;
    case ScheduleTargetType.FOLLOW_USER:
      if (!/^\d+$/.test(s.targetId)) return '対象の投稿者を選ぶか、ユーザーID (数字) を入力してください';
      break;
    default:
      if (!s.targetMyListUrl) return '対象のマイリストを選んでください';
  }
  if (s.daysOfWeek.length === 0 || s.daysOfWeek.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    return '曜日を1つ以上選んでください';
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time)) return '時刻を入力してください';
  return null;
}
