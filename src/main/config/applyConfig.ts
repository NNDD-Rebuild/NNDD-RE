import { setLogLevel, setLogRotation } from '../util/Logger';
import { ImageCache } from '../util/ImageCache';
import { getConfigStore } from './ConfigStore';

/**
 * 起動時にしか読まない設定を main 側へ反映する (起動時と、バックアップの復元後に呼ぶ)。
 * トレイと内蔵HTTPサーバーは対象外で、アプリの再起動後に反映される
 */
export function applyConfigToMain(): void {
  const config = getConfigStore();
  setLogLevel(config.get('logLevel'));
  setLogRotation(config.get('logRotation'));
  const { enabled, maxSizeMb } = config.get('imageCache');
  ImageCache.setEnabled(enabled);
  ImageCache.setMaxSizeMb(maxSizeMb);
}
