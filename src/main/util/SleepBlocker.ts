import { powerSaveBlocker } from 'electron';
import { createLogger } from './Logger';

const log = createLogger('SleepBlocker');

/**
 * 録画中など、PC が自動でスリープすると困る間だけスリープを防ぐ (画面が消えるのは防がない)。
 * 理由ごとに on / off し、1 つでも残っている間は防ぐ
 */
const reasons = new Set<string>();
let blockerId: number | null = null;

export function setSleepBlocked(reason: string, blocked: boolean): void {
  if (blocked) reasons.add(reason);
  else reasons.delete(reason);
  if (reasons.size > 0 && blockerId === null) {
    blockerId = powerSaveBlocker.start('prevent-app-suspension');
    log.info(`sleep blocked: ${reason}`);
  } else if (reasons.size === 0 && blockerId !== null) {
    powerSaveBlocker.stop(blockerId);
    blockerId = null;
    log.info('sleep unblocked');
  }
}
