import { useRef, useState } from 'react';
import type { MyList } from '@shared/types';
import { IpcChannel } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';
import { isSameMylistSource } from '@shared/utils/parseMylistUrl';

/**
 * ログイン中アカウントのマイリスト一覧を取得し、個別/一括で登録する。
 * mylists は登録済み判定用、reloadMylists は登録後の左ペイン再読込用。
 */
export function useMylistAccountImport({
  mylists,
  reloadMylists
}: {
  mylists: MyList[];
  reloadMylists: () => void;
}) {
  const [accountFetching, setAccountFetching] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [accountMylists, setAccountMylists] = useState<MyList[] | null>(null);
  const [importingIds, setImportingIds] = useState<Set<string>>(new Set());

  /** 取得したもののうち、登録済みのものの URL */
  const registeredAccountUrls = new Set(
    accountMylists?.filter((ml) => mylists.some((m) => !m.isDir && isSameMylistSource(m, ml))).map((ml) => ml.myListUrl)
  );

  /** アカウントを切り替えるたびに増える番号。前のアカウントで始めた取得・登録の続きを捨てる */
  const accountSeqRef = useRef(0);

  // アカウントのマイリスト一覧を取得
  const handleFetchAccount = async (): Promise<void> => {
    const seq = accountSeqRef.current;
    setAccountFetching(true);
    setAccountError(null);
    setAccountMylists(null);
    try {
      const list = await window.nndd.invoke<MyList[]>(IpcChannel.MYLIST_FETCH_ACCOUNT);
      if (seq === accountSeqRef.current) setAccountMylists(list);
    } catch (e) {
      if (seq === accountSeqRef.current) setAccountError(toUserFriendlyErrorMessage(e));
    } finally {
      if (seq === accountSeqRef.current) setAccountFetching(false);
    }
  };

  /** アカウントを切り替えたときに、前のアカウントの取得結果を捨てる */
  const resetAccountFetch = (): void => {
    accountSeqRef.current++;
    setAccountFetching(false);
    setAccountMylists(null);
    setAccountError(null);
    setImportingIds(new Set());
  };

  const handleImportOne = async (ml: MyList): Promise<void> => {
    const seq = accountSeqRef.current;
    setAccountError(null);
    setImportingIds((prev) => new Set(prev).add(ml.myListUrl));
    try {
      const { existing } = await window.nndd.invoke<{ existing: string | null }>(IpcChannel.MYLIST_ADD, ml);
      if (existing !== null && seq === accountSeqRef.current) setAccountError(`「${ml.myListName}」は、「${existing}」としてすでに登録されています`);
      reloadMylists();
    } catch (e) {
      if (seq === accountSeqRef.current) setAccountError(`「${ml.myListName}」を登録できませんでした: ${toUserFriendlyErrorMessage(e)}`);
    } finally {
      setImportingIds((prev) => {
        const next = new Set(prev);
        next.delete(ml.myListUrl);
        return next;
      });
    }
  };

  const handleImportAll = async (): Promise<void> => {
    if (!accountMylists) return;
    const targets = accountMylists.filter((ml) => !registeredAccountUrls.has(ml.myListUrl));
    const seq = accountSeqRef.current;
    setAccountError(null);
    let failed = 0;
    let firstError = '';
    // 登録できないものがあっても、残りの登録を続ける
    for (const ml of targets) {
      // 残りを、切り替えた先のアカウントに登録しない
      if (seq !== accountSeqRef.current) return;
      try {
        await window.nndd.invoke(IpcChannel.MYLIST_ADD, ml);
      } catch (e) {
        if (failed++ === 0) firstError = toUserFriendlyErrorMessage(e);
      }
    }
    if (seq !== accountSeqRef.current) return;
    reloadMylists();
    if (failed > 0) setAccountError(`${targets.length}件中${failed}件を登録できませんでした: ${firstError}`);
  };

  return {
    accountFetching,
    accountError,
    accountMylists,
    setAccountMylists,
    registeredAccountUrls,
    resetAccountFetch,
    importingIds,
    handleFetchAccount,
    handleImportOne,
    handleImportAll
  };
}
