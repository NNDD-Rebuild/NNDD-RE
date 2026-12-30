import { useEffect, useState } from 'react';
import type { Schedule, MyList } from '@shared/types';
import { ScheduleTargetType } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { normalizeSchedule, validateSchedule } from '@shared/utils/schedule';
import { useConfig } from '@renderer/hooks/useConfig';
import { useAppStore } from '@renderer/store/useAppStore';
import { Btn, Card, CheckRow, Hint, NumberCommitInput, RadioGroup, Row, Section, Select, SettingsPage, StatusText, TextInput } from './common';

interface FollowUserOption {
  id: string;
  nickname: string;
  iconUrl: string;
}

/**
 * 設定 > ダウンロード > スケジュール。
 *
 * 元: src/ScheduleWindow.mxml + ScheduleManager.as
 *
 * 曜日 + 時刻指定で対象 (マイリスト/シリーズ/フォロー投稿者) を自動更新+新着DL。
 */
export function ScheduleSettings(): JSX.Element {
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [mylists, setMylists] = useState<MyList[]>([]);
  const [followUsers, setFollowUsers] = useState<FollowUserOption[]>([]);
  const [editing, setEditing] = useState<Schedule | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const reload = (): void => {
    window.nndd
      .invoke<Schedule[]>(window.nndd.channels.SCHEDULE_LIST)
      .then((rows) =>
        setSchedules(
          rows.map((r) => ({
            ...r,
            targetType: r.targetType || ScheduleTargetType.MYLIST,
            lastRun: r.lastRun ? new Date(r.lastRun) : null
          }))
        )
      )
      .catch((e: unknown) => setError(`スケジュールを読み込めませんでした: ${toUserFriendlyErrorMessage(e)}`));
    window.nndd
      .invoke<MyList[]>(window.nndd.channels.MYLIST_LIST)
      .then((list) => setMylists(list.filter((m) => !m.isDir)))
      .catch((e: unknown) => setError(`マイリストを読み込めませんでした: ${toUserFriendlyErrorMessage(e)}`));
    window.nndd
      .invoke<FollowUserOption[]>(window.nndd.channels.FOLLOW_USERS)
      .then(setFollowUsers)
      .catch(() => setFollowUsers([]));
  };

  // スケジュールはアカウントごと。切り替えたら読み込み直す
  const activeAccountId = useAppStore((s) => s.accounts.activeId);
  useEffect(() => {
    setError(null);
    reload();
  }, [activeAccountId]);

  const startEdit = (s: Schedule): void => {
    setFormError(null);
    setEditing(s);
  };

  const startNew = (): void => {
    startEdit({
      id: crypto.randomUUID(),
      name: '',
      targetType: ScheduleTargetType.MYLIST,
      targetMyListUrl: mylists[0]?.myListUrl ?? '',
      targetId: '',
      daysOfWeek: [1, 2, 3, 4, 5], // 月-金
      time: '03:00',
      enabled: true,
      makeSubfolder: false,
      lastRun: null
    });
  };

  const save = async (): Promise<void> => {
    if (!editing || saving) return;
    const next = normalizeSchedule(editing);
    const problem = validateSchedule(next);
    if (problem) {
      setFormError(problem);
      return;
    }
    if (!next.name) next.name = targetLabel(next, mylists, followUsers);
    setSaving(true);
    setFormError(null);
    try {
      await window.nndd.invoke(window.nndd.channels.SCHEDULE_ADD, next);
      setEditing(null);
      reload();
    } catch (e) {
      setFormError(`保存できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string): Promise<void> => {
    setError(null);
    try {
      await window.nndd.invoke(window.nndd.channels.SCHEDULE_REMOVE, id);
    } catch (e) {
      setError(`削除できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    }
    reload();
  };

  const toggleDay = (d: number): void => {
    if (!editing) return;
    const has = editing.daysOfWeek.includes(d);
    setEditing({
      ...editing,
      daysOfWeek: has
        ? editing.daysOfWeek.filter((x) => x !== d)
        : [...editing.daysOfWeek, d].sort()
    });
  };

  return (
    <SettingsPage>
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-base font-bold">自動ダウンロードスケジュール</h2>
        <Btn variant="primary" onClick={startNew}>
          新規スケジュール
        </Btn>
      </div>

      {error && (
        <div className="mb-3">
          <StatusText kind="error">{error}</StatusText>
        </div>
      )}

      {mylists.length === 0 && (
        <Hint className="mb-3">
          マイリストが登録されていません。先にマイリストタブで登録してください。
        </Hint>
      )}

      {/* 一覧 */}
      <table className="nndd-datagrid mb-4 whitespace-nowrap !w-max min-w-full">
        <thead>
          <tr>
            <th className="w-12">有効</th>
            <th>名前</th>
            <th className="w-16">種別</th>
            <th>対象</th>
            <th className="w-32">曜日</th>
            <th className="w-20">時刻</th>
            <th className="w-32">最終実行</th>
            <th className="w-28">操作</th>
          </tr>
        </thead>
        <tbody>
          {schedules.length === 0 && (
            <tr>
              <td colSpan={8} className="text-nndd-subtext text-center py-3">
                スケジュールは未設定
              </td>
            </tr>
          )}
          {schedules.map((s) => (
            <tr key={s.id}>
              <td>{s.enabled ? '✓' : ''}</td>
              <td>{s.name}</td>
              <td>{targetTypeLabel(s.targetType)}</td>
              <td title={targetLabel(s, mylists, followUsers)}>
                {targetLabel(s, mylists, followUsers)}
              </td>
              <td>{daysToStr(s.daysOfWeek)}</td>
              <td>{s.time}</td>
              <td className="text-xs">
                {s.lastRun
                  ? new Date(s.lastRun).toLocaleString('ja-JP')
                  : '-'}
              </td>
              <td>
                <span className="flex gap-1">
                  <Btn onClick={() => startEdit(s)}>編集</Btn>
                  <Btn variant="danger" onClick={() => remove(s.id)}>
                    削除
                  </Btn>
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {/* 編集フォーム */}
      {editing && (
        <Card title="スケジュール編集">
          <Row label="名前">
            <TextInput
              value={editing.name}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              placeholder="空欄なら対象の名前になります"
              className="w-full"
            />
          </Row>
          <Row label="対象種別">
            <Select
              value={editing.targetType}
              onChange={(e) =>
                setEditing({
                  ...editing,
                  targetType: e.target.value as Schedule['targetType'],
                  // targetId はシリーズIDと投稿者IDで共用のため、種別を変えたら前の値を残さない
                  targetId: ''
                })
              }
              className="w-full"
            >
              <option value={ScheduleTargetType.MYLIST}>マイリスト</option>
              <option value={ScheduleTargetType.SERIES}>シリーズ</option>
              <option value={ScheduleTargetType.FOLLOW_USER}>フォロー中の投稿者</option>
            </Select>
          </Row>

          {editing.targetType === ScheduleTargetType.SERIES ? (
            <Row label="シリーズID/URL">
              <TextInput
                value={editing.targetId}
                onChange={(e) => setEditing({ ...editing, targetId: e.target.value })}
                placeholder="例: 12345 または https://www.nicovideo.jp/series/12345"
                className="w-full"
              />
            </Row>
          ) : editing.targetType === ScheduleTargetType.FOLLOW_USER ? (
            <Row label="対象投稿者">
              {followUsers.length === 0 ? (
                <TextInput
                  value={editing.targetId}
                  onChange={(e) => setEditing({ ...editing, targetId: e.target.value })}
                  placeholder="ユーザーID"
                  className="w-full"
                />
              ) : (
                <Select
                  value={editing.targetId}
                  onChange={(e) => setEditing({ ...editing, targetId: e.target.value })}
                  className="w-full"
                >
                  <option value="">選択してください</option>
                  {editing.targetId && !followUsers.some((u) => u.id === editing.targetId) && (
                    <option value={editing.targetId}>ユーザーID {editing.targetId}</option>
                  )}
                  {followUsers.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.nickname}
                    </option>
                  ))}
                </Select>
              )}
            </Row>
          ) : (
            <Row label="対象マイリスト">
              <Select
                value={editing.targetMyListUrl}
                onChange={(e) => setEditing({ ...editing, targetMyListUrl: e.target.value })}
                className="w-full"
              >
                {!mylists.some((ml) => ml.myListUrl === editing.targetMyListUrl) && (
                  <option value={editing.targetMyListUrl}>
                    {editing.targetMyListUrl ? `(未登録) ${editing.targetMyListUrl}` : '選択してください'}
                  </option>
                )}
                {mylists.map((ml) => (
                  <option key={ml.myListUrl} value={ml.myListUrl}>
                    {ml.myListName}
                  </option>
                ))}
              </Select>
            </Row>
          )}
          <Row label="曜日">
            <div className="flex gap-1">
              {['日', '月', '火', '水', '木', '金', '土'].map((label, d) => (
                <Btn
                  key={d}
                  variant={editing.daysOfWeek.includes(d) ? 'primary' : 'default'}
                  onClick={() => toggleDay(d)}
                  className="w-8 px-0"
                >
                  {label}
                </Btn>
              ))}
            </div>
          </Row>
          <Row label="時刻 (HH:MM)">
            <input
              type="time"
              value={editing.time}
              onChange={(e) => setEditing({ ...editing, time: e.target.value })}
              className="bg-nndd-bg border border-nndd-border rounded px-2 py-1 text-sm"
            />
          </Row>
          <CheckRow
            checked={editing.makeSubfolder}
            onChange={(v) => setEditing({ ...editing, makeSubfolder: v })}
            label="対象の名前でフォルダを作成して保存"
            hint="マイリスト名 / シリーズ名 / 投稿者名のサブフォルダに保存します"
          />
          <CheckRow
            checked={editing.enabled}
            onChange={(v) => setEditing({ ...editing, enabled: v })}
            label="有効"
          />
          {formError && <StatusText kind="error">{formError}</StatusText>}
          <div className="flex gap-2">
            <Btn variant="primary" onClick={() => void save()} disabled={saving}>
              保存
            </Btn>
            <Btn onClick={() => setEditing(null)}>キャンセル</Btn>
          </div>
        </Card>
      )}

      <MylistRenewSection />
    </SettingsPage>
  );
}

/** マイリストの自動更新 (ダウンロードはせず、未再生の件数だけを更新する) */
function MylistRenewSection(): JSX.Element {
  const [mode, setMode] = useConfig('mylistRenew.mode');
  const [intervalMin, setIntervalMin] = useConfig('mylistRenew.intervalMin');
  const [listDelaySec, setListDelaySec] = useConfig('mylistRenew.listDelaySec');

  return (
    <Section title="マイリストの自動更新">
      <Hint className="mb-3">
        登録しているすべてのマイリストを取得し直し、未再生の件数を更新します。ダウンロードはしません
        (マイリストタブの「一括更新」と同じです)。
      </Hint>
      <Row label="更新するとき">
        <RadioGroup
          name="mylistRenewMode"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'off', label: '自動では更新しない' },
            { value: 'startup', label: '起動時だけ' },
            { value: 'interval', label: '起動時と、一定の間隔ごと' }
          ]}
        />
      </Row>
      {mode === 'interval' && (
        <Row label="更新の間隔">
          <NumberCommitInput min={15} max={1440} className="w-20" value={intervalMin} onCommit={setIntervalMin} />
          <Hint>分 (15〜1440)</Hint>
        </Row>
      )}
      {mode !== 'off' && (
        <Row label="マイリストごとに空ける時間" hint="登録しているマイリストが多いときは、長めにするとニコニコへの負担を減らせます。">
          <NumberCommitInput min={1} max={600} className="w-20" value={listDelaySec} onCommit={setListDelaySec} />
          <Hint>秒 (1〜600)</Hint>
        </Row>
      )}
    </Section>
  );
}

function targetTypeLabel(t: Schedule['targetType']): string {
  switch (t) {
    case ScheduleTargetType.SERIES:
      return 'シリーズ';
    case ScheduleTargetType.FOLLOW_USER:
      return '投稿者';
    case ScheduleTargetType.MYLIST:
    default:
      return 'マイリスト';
  }
}

function targetLabel(
  s: Schedule,
  mylists: MyList[],
  followUsers: FollowUserOption[]
): string {
  switch (s.targetType) {
    case ScheduleTargetType.SERIES:
      return s.targetId || '(未設定)';
    case ScheduleTargetType.FOLLOW_USER:
      return (
        followUsers.find((u) => u.id === s.targetId)?.nickname ||
        s.targetId ||
        '(未設定)'
      );
    case ScheduleTargetType.MYLIST:
    default:
      return (
        mylists.find((m) => m.myListUrl === s.targetMyListUrl)?.myListName ??
        s.targetMyListUrl
      );
  }
}

function daysToStr(days: number[]): string {
  const labels = ['日', '月', '火', '水', '木', '金', '土'];
  return [...days]
    .sort()
    .map((d) => labels[d])
    .join('');
}
