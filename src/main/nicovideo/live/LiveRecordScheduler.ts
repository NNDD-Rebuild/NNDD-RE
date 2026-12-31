import type { LiveProgramSummary, LiveRecordReservation, LiveRecordReserveRequest } from '@shared/types';
import { getConfigStore } from '../../config/ConfigStore';
import type { DownloadManager } from '../../downloader/DownloadManager';
import type { TrayManager } from '../../tray/TrayManager';
import { createLogger } from '../../util/Logger';
import { setSleepBlocked } from '../../util/SleepBlocker';
import { NicoApiError } from '../NicoHttp';
import { AccountManager } from '../auth/AccountManager';
import { fetchLiveWatchPage } from './LiveWatchPage';

const log = createLogger('LiveRecordScheduler');

/** 確認の間隔 */
const CHECK_INTERVAL_MS = 30_000;
/**
 * 開始予定のこの時間前になったら録画ジョブを積む (放送開始の待機に入る)。
 * 開始が少し早まる・視聴セッションの接続に時間がかかる場合でも、冒頭を取り逃がさないための余裕
 */
const LEAD_MS = 3 * 60_000;
/** 開始予定のこの時間前から、PC の自動スリープを防ぐ。ずっと防ぐと、何日も先の予約だけでスリープしなくなる */
const KEEP_AWAKE_MS = 60 * 60_000;
/** 開始予定をこれより過ぎてから録画を始めたら、冒頭が録れていないことを知らせる */
const LATE_MS = 60_000;

/**
 * 生放送の録画予約。放送予定の番組を、開始時刻になったら自動で録画する。
 *
 * 予約は設定 (liveRecordReservations) に保存するので、アプリを再起動しても残る。
 * 動くのはアプリが起動している間だけ (トレイ常駐でもよい)。
 */
export class LiveRecordScheduler {
  private timer: NodeJS.Timeout | null = null;
  /** 終了予定を過ぎた予約の、番組の状態を確認しているもの */
  private readonly checking = new Set<LiveRecordReservation['programId']>();

  constructor(
    private readonly dlManager: DownloadManager,
    private readonly trayManager: TrayManager | null | undefined,
    /** 利用者の操作によらずに、予約が一覧から外れたときに呼ぶ */
    private readonly onTaken: () => void
  ) {}

  start(): void {
    this.stop();
    log.info(`live record scheduler started (reservations=${this.list().length})`);
    this.timer = setInterval(() => this.tick(), CHECK_INTERVAL_MS);
    this.tick();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    setSleepBlocked('reservation', false);
  }

  /** 全アカウント分の予約。マルチアカウント導入前の予約 (account 未設定) も含む */
  private all(): LiveRecordReservation[] {
    return getConfigStore().get('liveRecordReservations') ?? [];
  }

  /** 今のアカウントの予約。account 未設定 (導入前) のものは今のアカウントの扱いにする */
  list(): LiveRecordReservation[] {
    const account = AccountManager.key;
    return this.all().filter((r) => (r.account ?? account) === account);
  }

  /** 予約を追加する。同じ番組が既にあれば置き換える */
  reserve(req: LiveRecordReserveRequest): void {
    if (!/^lv\d+$/i.test(req.programId)) throw new Error('録画予約できるのは番組ID (lv) の番組だけです');
    const account = AccountManager.key;
    const programId = req.programId.toLowerCase();
    // 同じ番組を別のアカウントで予約していても、そちらは残す
    const next = this.all().filter((r) => !(r.programId === programId && (r.account ?? account) === account));
    next.push({ ...req, programId, reservedAtMs: Date.now(), account });
    next.sort((a, b) => a.beginAtMs - b.beginAtMs);
    getConfigStore().set('liveRecordReservations', next);
    log.info(`reserved ${programId} (begin=${new Date(req.beginAtMs).toISOString()})`);
    // 開始間近の番組を予約した場合に、次の確認を待たず始める
    this.tick();
  }

  unreserve(programId: string): void {
    const id = programId.toLowerCase();
    const account = AccountManager.key;
    const next = this.all().filter((r) => !(r.programId === id && (r.account ?? account) === account));
    getConfigStore().set('liveRecordReservations', next);
    log.info(`unreserved ${id}`);
    this.tick();
  }

  /** 一覧画面のカード用 */
  listAsPrograms(): LiveProgramSummary[] {
    return this.list().map((r) => ({
      programId: r.programId,
      title: r.title,
      thumbnailUrl: r.thumbnailUrl,
      status: 'RELEASED',
      beginAtMs: r.beginAtMs,
      endAtMs: r.endAtMs,
      ownerName: r.ownerName,
      ownerIconUrl: '',
      providerType: '',
      isMemberOnly: false
    }));
  }

  private tick(): void {
    const now = Date.now();
    const all = this.all();
    // 録画は今ログインしているアカウントで行うので、今のアカウントの予約だけ実行する (他は残す)
    const account = AccountManager.key;
    const mine = all.filter((r) => (r.account ?? account) === account);
    const due = mine.filter((r) => now >= r.beginAtMs - LEAD_MS);
    // 録画を始めたあとは DownloadManager が防ぐ
    setSleepBlocked('reservation', mine.some((r) => !due.includes(r) && now >= r.beginAtMs - KEEP_AWAKE_MS));
    if (due.length === 0) return;
    // アプリが止まっている間に終了予定を過ぎたもの。延長して放送中のことがあるので、番組の状態を見て決める
    const overdue = due.filter((r) => r.endAtMs > 0 && now > r.endAtMs);
    for (const r of overdue) void this.checkOverdue(r);
    this.begin(due.filter((r) => !overdue.includes(r)));
  }

  /** 予約を外す。取り消し済みで残っていなければ false */
  private take(r: LiveRecordReservation): boolean {
    const all = this.all();
    const next = all.filter((x) => !(x.programId === r.programId && x.account === r.account));
    if (next.length === all.length) return false;
    getConfigStore().set('liveRecordReservations', next);
    this.onTaken();
    return true;
  }

  /** 終了予定を過ぎた予約を、放送中なら録画し、終わっていれば知らせる */
  private async checkOverdue(r: LiveRecordReservation): Promise<void> {
    if (this.checking.has(r.programId)) return;
    this.checking.add(r.programId);
    const account = AccountManager.key;
    try {
      let ended: boolean;
      try {
        ended = (await fetchLiveWatchPage(r.programId)).program.status === 'ENDED';
      } catch (e) {
        // 番組が削除されたなど。それ以外 (通信エラー) は予約を残し、次の確認でやり直す
        if (!(e instanceof NicoApiError) || (e.httpStatus !== 404 && e.httpStatus !== 410)) throw e;
        ended = true;
      }
      if (AccountManager.key !== account) return;
      if (!ended) {
        this.begin([r]);
        return;
      }
      if (!this.take(r)) return;
      log.warn(`reservation expired: ${r.programId} (ended ${new Date(r.endAtMs).toISOString()})`);
      this.trayManager?.notify('録画予約を実行できませんでした', `${r.title} は放送が終了していました`);
    } catch (e) {
      log.warn(`overdue reservation check failed, retrying later: ${r.programId}`, e);
    } finally {
      this.checking.delete(r.programId);
    }
  }

  private begin(list: LiveRecordReservation[]): void {
    for (const r of list) {
      // 先に予約から外してから積む (積んだあとの失敗で、次の確認で二重に積まれないように)
      if (!this.take(r)) continue;
      log.info(`start reserved record: ${r.programId}`);
      this.dlManager.enqueue({ videoId: r.programId, record: true, thumbnailUrl: r.thumbnailUrl || undefined, source: 'live_record' });
      const late = Date.now() - r.beginAtMs > LATE_MS;
      this.trayManager?.notify(
        '録画予約を開始',
        late ? `${r.title} (開始予定を過ぎていたため、途中からの録画になります)` : r.title
      );
    }
  }
}
