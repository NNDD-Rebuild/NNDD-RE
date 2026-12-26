import { useRef, useState } from 'react';
import type { DataScope, GistSummary, SyncProfile } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { RevisionHistoryModal } from './RevisionHistoryModal';
import { Btn, Card, CheckRow, Hint, StatusText } from '../common';

const SCOPE_LABELS: { key: keyof DataScope; label: string }[] = [
  { key: 'config', label: 'アプリ設定 (プレイヤー・UI・LAN共有等)' },
  { key: 'ngList', label: 'NGリスト (コメント/タグ/ユーザー)' },
  { key: 'myList', label: 'マイリスト登録一覧' },
  { key: 'schedule', label: 'スケジュール (予約DL)' },
  { key: 'savedSearch', label: '保存検索' },
  { key: 'playlist', label: '自作プレイリスト' },
  { key: 'history', label: '視聴履歴 (データ量が多いため既定OFF)' }
];

type ProfileDraft = { dataScope?: DataScope; autoUploadEnabled?: boolean };

export function ProfileEditor({
  profile,
  onChangeScope,
  onChangeAutoUpload,
  onUpload,
  onDownload,
  onLinkGist,
  uploading,
  downloading,
  resultMessage
}: {
  profile: SyncProfile;
  /** 保存と一覧の読み直しが終わると resolve する */
  onChangeScope: (scope: DataScope) => Promise<void>;
  onChangeAutoUpload: (enabled: boolean) => Promise<void>;
  onUpload: () => void;
  onDownload: () => void;
  onLinkGist: (gistId: string) => void;
  uploading: boolean;
  downloading: boolean;
  resultMessage: string | null;
}): JSX.Element {
  const [candidates, setCandidates] = useState<GistSummary[] | null>(null);
  const [candidatesError, setCandidatesError] = useState<string | null>(null);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [showRevisionHistory, setShowRevisionHistory] = useState(false);

  // 保存が終わる前に続けて切り替えたとき、前の変更を失わないように、変更中の値を手元に持つ。
  // 全ての保存が終わったら捨てて、保存されている値の表示に戻す (失敗したときは元の値に戻る)
  const [draft, setDraft] = useState<ProfileDraft>({});
  const draftRef = useRef<ProfileDraft>({});
  const savingRef = useRef(0);
  const dataScope = draft.dataScope ?? profile.dataScope;
  const autoUploadEnabled = draft.autoUploadEnabled ?? !!profile.autoUploadEnabled;

  const save = async (patch: ProfileDraft, action: () => Promise<void>): Promise<void> => {
    draftRef.current = { ...draftRef.current, ...patch };
    setDraft(draftRef.current);
    savingRef.current++;
    try {
      await action();
    } finally {
      if (--savingRef.current === 0) {
        draftRef.current = {};
        setDraft({});
      }
    }
  };

  const toggleScope = (key: keyof DataScope): void => {
    const current = draftRef.current.dataScope ?? profile.dataScope;
    const next = { ...current, [key]: !current[key] };
    void save({ dataScope: next }, () => onChangeScope(next));
  };

  const handleShowCandidates = async (): Promise<void> => {
    setLoadingCandidates(true);
    setCandidatesError(null);
    try {
      const list = await window.nndd.invoke<GistSummary[]>(
        window.nndd.channels.BACKUP_LIST_CANDIDATE_GISTS
      );
      setCandidates(list ?? []);
    } catch (e) {
      setCandidatesError(`Gistを検索できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    } finally {
      setLoadingCandidates(false);
    }
  };

  const handleDownload = (): void => {
    if (
      !window.confirm(
        'ローカルのデータは選択中の同期対象について、Gistの内容で全て置き換えられます (視聴履歴だけは、この PC に無いものを追加します)。よろしいですか?'
      )
    ) {
      return;
    }
    onDownload();
  };

  return (
    <Card title={profile.name}>

      <div>
        <Hint className="mb-2">同期対象データ</Hint>
        {SCOPE_LABELS.map((s) => (
          <CheckRow
            key={s.key}
            checked={!!dataScope[s.key]}
            onChange={() => toggleScope(s.key)}
            label={s.label}
          />
        ))}
      </div>

      <div>
        <CheckRow
          checked={autoUploadEnabled}
          onChange={(v) => void save({ autoUploadEnabled: v }, () => onChangeAutoUpload(v))}
          label="アプリ起動時・終了時に自動アップロード"
          hint="このプロファイルがアクティブな間のみ有効です。前回アップロード時から変更がない場合はスキップされます。ダウンロードは自動実行されません(手動のみ)。"
        />
        {autoUploadEnabled && profile.autoUploadBlocked && (
          <StatusText kind="error">{profile.autoUploadBlocked}</StatusText>
        )}
      </div>

      <div>
        <Hint className="mb-2">Gist連携</Hint>
        {profile.gistId ? (
          <div className="text-xs">連携済み (Gist ID: {profile.gistId})</div>
        ) : (
          <div className="space-y-2">
            <Hint>
              未連携です。「アップロード」を実行すると新規Gistが自動作成されます。
              既存のGistに連携する場合は下から選択してください。
            </Hint>
            <Btn onClick={handleShowCandidates} disabled={loadingCandidates}>
              {loadingCandidates ? '検索中…' : '既存Gistを検索'}
            </Btn>
            {candidatesError && <StatusText kind="error">{candidatesError}</StatusText>}
            {candidates && (
              <div className="border border-nndd-border rounded divide-y divide-nndd-border max-h-40 overflow-y-auto">
                {candidates.length === 0 ? (
                  <div className="text-xs text-nndd-subtext italic px-2 py-1.5">
                    候補が見つかりませんでした
                  </div>
                ) : (
                  candidates.map((g) => (
                    <div
                      key={g.id}
                      className="flex items-center justify-between px-2 py-1.5 text-xs hover:bg-nndd-border/30"
                    >
                      <span className="truncate">{g.description}</span>
                      <Btn onClick={() => onLinkGist(g.id)} className="shrink-0 ml-2">
                        連携
                      </Btn>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex gap-2">
        <Btn variant="primary" onClick={onUpload} disabled={uploading || downloading}>
          {uploading ? 'アップロード中…' : 'アップロード'}
        </Btn>
        <Btn onClick={handleDownload} disabled={uploading || downloading || !profile.gistId}>
          {downloading ? 'ダウンロード中…' : 'ダウンロード'}
        </Btn>
        <Btn
          onClick={() => setShowRevisionHistory(true)}
          disabled={uploading || downloading || !profile.gistId}
          title="過去のバージョンを見て、任意の時点へ復元できます"
        >
          世代履歴
        </Btn>
      </div>

      {resultMessage && <Hint>{resultMessage}</Hint>}

      {showRevisionHistory && (
        <RevisionHistoryModal
          profileId={profile.id}
          onClose={() => setShowRevisionHistory(false)}
        />
      )}
    </Card>
  );
}
