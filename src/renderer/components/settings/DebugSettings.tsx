import { useEffect, useState } from 'react';
import type { Mp4RepairProgress, Mp4RepairResult } from '@shared/types';
import { useConfig } from '@renderer/hooks/useConfig';
import { Btn, CheckRow, Hint, PageTitle, Section, SettingsPage, TextInput } from './common';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

/**
 * 設定 > デバッグ (開発者モード有効時のみ表示)
 *
 * - API ダンプ保存先の選択
 * - ダンプ対象API（Watch、セッション確立、コメント等）の選択
 * - ダンプの有効/無効制御
 */
type ApiDumpTarget = 'watch' | 'session' | 'comment';

const DUMP_TARGETS: { key: ApiDumpTarget; label: string; note: string }[] = [
  { key: 'watch', label: 'Watch v3/v3_guest API', note: '動画情報・セッション' },
  { key: 'session', label: 'セッション確立 API', note: 'DMS' },
  { key: 'comment', label: 'コメント取得 API', note: 'nvComment v1/threads' }
];

export function DebugSettings(): JSX.Element {
  const [apiDumpPath, setApiDumpPath] = useConfig('developer.apiDumpPath');
  const [apiDumpTargets = [], setApiDumpTargets] = useConfig('developer.apiDumpTargets');
  const [liveId, setLiveId] = useState('');
  const [liveRunning, setLiveRunning] = useState(false);
  const [liveResult, setLiveResult] = useState<string[]>([]);

  const [repairRunning, setRepairRunning] = useState(false);
  const [repairResult, setRepairResult] = useState<Mp4RepairResult | null>(null);
  const [repairError, setRepairError] = useState('');
  const [repairProgress, setRepairProgress] = useState<Mp4RepairProgress | null>(null);

  useEffect(() => {
    return window.nndd.on(window.nndd.channels.LIBRARY_REPAIR_MP4_PROGRESS, (p: Mp4RepairProgress) =>
      setRepairProgress(p)
    );
  }, []);

  const runRepair = async (dryRun: boolean): Promise<void> => {
    if (!dryRun && !window.confirm('ライブラリ内の対象 mp4 を書き換えます。事前にバックアップを取ることをおすすめします。実行しますか？')) {
      return;
    }
    setRepairRunning(true);
    setRepairError('');
    setRepairProgress(null);
    try {
      setRepairResult(
        await window.nndd.invoke<Mp4RepairResult>(window.nndd.channels.LIBRARY_REPAIR_MP4, { dryRun })
      );
    } catch (e) {
      setRepairResult(null);
      setRepairError(toUserFriendlyErrorMessage(e));
    } finally {
      setRepairRunning(false);
    }
  };

  const runLivePoc = async (): Promise<void> => {
    if (!liveId.trim()) return;
    setLiveRunning(true);
    setLiveResult([]);
    try {
      const lines = await window.nndd.invoke<string[]>(
        window.nndd.channels.LIVE_POC_RUN,
        liveId.trim()
      );
      setLiveResult(lines);
    } catch (e) {
      setLiveResult([`エラー: ${toUserFriendlyErrorMessage(e)}`]);
    } finally {
      setLiveRunning(false);
    }
  };

  const chooseDir = async (): Promise<void> => {
    const dir = await window.nndd.invoke<string | null>(
      window.nndd.channels.SYS_CHOOSE_DIRECTORY,
      apiDumpPath
    );
    if (dir) await setApiDumpPath(dir);
  };

  const openPath = async (): Promise<void> => {
    if (apiDumpPath) {
      await window.nndd.invoke(
        window.nndd.channels.SYS_OPEN_PATH,
        apiDumpPath
      );
    }
  };

  const toggleTarget = (target: ApiDumpTarget): void => {
    void setApiDumpTargets(
      apiDumpTargets.includes(target)
        ? apiDumpTargets.filter((t) => t !== target)
        : [...apiDumpTargets, target]
    );
  };

  return (
    <SettingsPage>
      <PageTitle title="🔧 デバッグ" />

      <Section title="API ダンプ">
        <Hint className="mb-3">
          動画ストリーミング時に取得するAPIの生データをJSONファイルに保存します。
          開発・デバッグ目的でのみ使用してください。
        </Hint>

        <div className="mb-3">
          <Hint className="mb-1">保存先:</Hint>
          <div className="flex items-center gap-2">
            <TextInput
              value={apiDumpPath ?? ''}
              readOnly
              className="flex-1"
              placeholder="(未設定の場合、プロジェクトルート直下の apitest フォルダ)"
            />
            <Btn onClick={chooseDir}>参照...</Btn>
            <Btn onClick={openPath} disabled={!apiDumpPath}>
              開く
            </Btn>
          </div>
        </div>

        <div className="mb-3">
          <Hint className="mb-2">ダンプ対象:</Hint>
          <div className="pl-3">
            {DUMP_TARGETS.map((t) => (
              <CheckRow
                key={t.key}
                checked={apiDumpTargets.includes(t.key)}
                onChange={() => toggleTarget(t.key)}
                label={
                  <>
                    {t.label}
                    <span className="text-xs text-nndd-subtext ml-2">({t.note})</span>
                  </>
                }
              />
            ))}
          </div>
        </div>

        <Hint className="bg-nndd-border/30 p-2 rounded">
          💡 設定を変更すると、次回の動画再生から新しい設定で記録されます。
        </Hint>
      </Section>

      <Section title="生放送 視聴フロー調査 (PoC)">
        <Hint className="mb-2">
          番組ID (lv...) を指定して watchページ・視聴WebSocket・HLS・コメントサーバーへ1回ずつ接続し、
          結果をログに出力します。トークン等はマスクされます。
        </Hint>
        <div className="flex items-center gap-2 mb-2">
          <TextInput
            value={liveId}
            onChange={(e) => setLiveId(e.target.value)}
            className="flex-1"
            placeholder="lv123456789"
          />
          <Btn onClick={() => void runLivePoc()} disabled={liveRunning || !liveId.trim()}>
            {liveRunning ? '実行中...' : '実行'}
          </Btn>
        </div>
        {liveResult.length > 0 && (
          <pre className="text-[11px] bg-nndd-bg border border-nndd-border p-2 max-h-80 overflow-auto whitespace-pre-wrap break-all">
            {liveResult.join('\n')}
          </pre>
        )}
      </Section>

      <Section title="本家 NNDD 互換修復 (mp4)">
        <Hint className="mb-2">
          以前の NNDD-RE (mediabunny 結合) でダウンロードした mp4 は、本家 NNDD で再生できないことがあります。
          ライブラリ内の mp4 の edit list (moov 部分のみ) を書き換えて、再生できる形に直します。
          映像・音声データは変わらず、ファイルサイズも同じです。対象外のファイルには触りません。
          先に「調べる」で対象を確認し、実行前にバックアップを取ることをおすすめします。
        </Hint>
        <div className="flex items-center gap-2 mb-2">
          <Btn onClick={() => void runRepair(true)} disabled={repairRunning}>
            {repairRunning ? '処理中...' : '調べる'}
          </Btn>
          <Btn
            onClick={() => void runRepair(false)}
            disabled={repairRunning || !repairResult || !repairResult.dryRun || repairResult.targets.length === 0}
          >
            修復を実行
          </Btn>
          {repairRunning && (
            <Btn onClick={() => void window.nndd.invoke(window.nndd.channels.LIBRARY_REPAIR_MP4_CANCEL)}>中断</Btn>
          )}
        </div>
        {repairRunning && (
          <div className="mb-2">
            <div className="h-2 bg-nndd-border rounded overflow-hidden">
              <div
                className="h-full bg-nndd-accent transition-all"
                style={{
                  width:
                    repairProgress?.total != null && repairProgress.total > 0
                      ? `${Math.round((repairProgress.done / repairProgress.total) * 100)}%`
                      : '0%'
                }}
              />
            </div>
            <Hint className="mt-1">
              {repairProgress?.total == null
                ? 'mp4 を探しています...'
                : `${repairProgress.done} / ${repairProgress.total} 件 (対象 ${repairProgress.targets} 件)`}
            </Hint>
            {repairProgress && (
              <Hint className="truncate">
                {repairProgress.current}
              </Hint>
            )}
          </div>
        )}
        {repairError && <Hint className="text-red-500">エラー: {repairError}</Hint>}
        {repairResult && (
          <>
            <Hint className="mb-1">
              {repairResult.dryRun ? '調査' : '修復'}結果: mp4 {repairResult.scanned} 件を確認 / 対象{' '}
              {repairResult.targets.length} 件{repairResult.dryRun ? '' : ' (修復済み)'} / 失敗{' '}
              {repairResult.failed.length} 件{repairResult.cancelled ? ' (中断しました)' : ''}
            </Hint>
            {(repairResult.targets.length > 0 || repairResult.failed.length > 0) && (
              <pre className="text-[11px] bg-nndd-bg border border-nndd-border p-2 max-h-60 overflow-auto whitespace-pre-wrap break-all">
                {[
                  ...repairResult.targets,
                  ...repairResult.failed.map((f) => `[失敗] ${f.path}: ${f.error}`)
                ].join('\n')}
              </pre>
            )}
          </>
        )}
      </Section>

      <Section title="トラブルシューティング">
        <div className="space-y-2">
          <div>
            <strong className="text-xs">Q: ファイルが生成されない</strong>
            <Hint className="ml-2 mt-1">
              A: 保存先フォルダが存在するか確認してください。存在しない場合は自動作成されます。
              ダンプ対象が1つ以上チェックされているか確認してください。
            </Hint>
          </div>
          <div>
            <strong className="text-xs">Q: ファイルサイズが大きい</strong>
            <Hint className="ml-2 mt-1">
              A: Watch v3 APIのレスポンスは数MBになることがあります。
              複数の動画を再生するとフォルダが大きくなるため、不要なファイルは削除してください。
            </Hint>
          </div>
          <div>
            <strong className="text-xs">Q: パフォーマンス低下を感じる</strong>
            <Hint className="ml-2 mt-1">
              A: ダンプ機能が無効な場合は、開発者モードをオフにしてください。
              設定タブの「開発者オプション」でオフにできます。
            </Hint>
          </div>
        </div>
      </Section>
    </SettingsPage>
  );
}
