import { useState } from 'react';
import type { MyList } from '@shared/types';
import { IpcChannel } from '@shared/types';
import { toUserFriendlyErrorMessage } from '@shared/utils/errorMessage';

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

  // アカウントのマイリスト一覧を取得
  const handleFetchAccount = async (): Promise<void> => {
    setAccountFetching(true);
    setAccountError(null);
    setAccountMylists(null);
    try {
      const list = await window.nndd.invoke<MyList[]>(IpcChannel.MYLIST_FETCH_ACCOUNT);
      setAccountMylists(list);
    } catch (e) {
      setAccountError(toUserFriendlyErrorMessage(e));
    } finally {
      setAccountFetching(false);
    }
  };

  /** アカウントを切り替えたときに、前のアカウントの取得結果を捨てる */
  const resetAccountFetch = (): void => {
    setAccountMylists(null);
    setAccountError(null);
    setImportingIds(new Set());
  };

  const handleImportOne = async (ml: MyList): Promise<void> => {
    setAccountError(null);
    setImportingIds((prev) => new Set(prev).add(ml.myListUrl));
    try {
      await window.nndd.invoke(IpcChannel.MYLIST_ADD, ml);
      reloadMylists();
    } catch (e) {
      setAccountError(`「${ml.myListName}」を登録できませんでした: ${toUserFriendlyErrorMessage(e)}`);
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
    const registeredSet = new Set(mylists.map((m) => m.myListUrl));
    const targets = accountMylists.filter((ml) => !registeredSet.has(ml.myListUrl));
    setAccountError(null);
    let failed = 0;
    let firstError = '';
    // 登録できないものがあっても、残りの登録を続ける
    for (const ml of targets) {
      try {
        await window.nndd.invoke(IpcChannel.MYLIST_ADD, ml);
      } catch (e) {
        if (failed++ === 0) firstError = toUserFriendlyErrorMessage(e);
      }
    }
    reloadMylists();
    if (failed > 0) setAccountError(`${targets.length}件中${failed}件を登録できませんでした: ${firstError}`);
  };

  return {
    accountFetching,
    accountError,
    accountMylists,
    setAccountMylists,
    resetAccountFetch,
    importingIds,
    handleFetchAccount,
    handleImportOne,
    handleImportAll
  };
}
