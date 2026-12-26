import NiconiComments from '@xpadev-net/niconicomments';
import type { BaseConfig, FormattedComment } from '@xpadev-net/niconicomments';
import type { NNDDREComment, NgListItem } from '@shared/types';
import { COMMENT_FONT_FAMILY } from '@shared/constants';
import { compileNgList, detectSpamUsers, isSpamComment, matchesNg, type CompiledNg } from '@shared/utils/ngMatch';

/**
 * ニコニココメント描画エンジン。
 * @xpadev-net/niconicomments ライブラリをラップする。
 *
 * 元の CommentRenderer (自前Canvas実装) を置き換え、
 * 公式プレイヤー互換の高精度なコメント描画を実現する。
 */

export interface CommentRenderConfig {
  /** コメントを表示するか */
  enabled: boolean;
  /** 不透明度 0..1 */
  opacity: number;
  /** 通常の文字のフォントファミリー。既定値のままなら、ニコニコに合わせたライブラリ側の指定を使う */
  fontFamily: string;
  /** ドロップシャドウ (文字縁取り) */
  dropShadow: boolean;
  /**
   * 文字縁の濃さ。
   *   - 'light': 薄い (contextStrokeOpacity=0.075)
   *   - 'normal': 標準 (contextStrokeOpacity=0.3)
   */
  outlineIntensity: 'light' | 'normal';
  /** ベースのMEDIUMフォントサイズ */
  baseFontSize: number;
  /** 全コメントのサイズ倍率 */
  sizeScale: number;
  /** 流れるコメントの表示時間 (秒)。コメント自身に @秒数 の指定があればそちらを優先する */
  showSecNaka: number;
  /**
   * コメントアート (CA) 保護モード。
   * true にすると同時刻 CA コメントを専用レイヤーに分離し
   * 通常コメントとの衝突を防ぐ (niconicomments keepCA オプション)。
   */
  keepCA: boolean;
  /** NGリスト */
  ngList: NgListItem[];
  /**
   * NGフィルタの強度。
   *   - 'weak':   NGワードは完全一致のみ適用 (誤爆を避けたい場合)
   *   - 'medium': 部分一致も適用 (デフォルト)
   *   - 'strong': 上記に加え、短時間の連投コメントも自動非表示
   */
  ngStrength: 'weak' | 'medium' | 'strong';
  /** 許可IDのみ表示 (許可IDのユーザーと投稿者のコメントだけを表示する) */
  permitOnly?: boolean;
}

export const DEFAULT_RENDER_CONFIG: CommentRenderConfig = {
  enabled: true,
  opacity: 1,
  fontFamily: COMMENT_FONT_FAMILY,
  dropShadow: true,
  outlineIntensity: 'light',
  baseFontSize: 36,
  sizeScale: 1,
  showSecNaka: 3,
  keepCA: true,
  ngList: [],
  ngStrength: 'medium'
};

/** 変わったら描画エンジンを作り直す設定 */
const ENGINE_CONFIG_KEYS = [
  'sizeScale',
  'showSecNaka',
  'fontFamily',
  'dropShadow',
  'outlineIntensity',
  'keepCA'
] as const satisfies readonly (keyof CommentRenderConfig)[];

/** @秒数 のコマンド (niconicomments の判定と同じ形) */
const DURATION_COMMAND = /^[@＠][0-9.]+/;

/**
 * 通常の文字のフォントだけを差し替えた fonts 設定を返す。既定値・不正な値なら undefined (ライブラリの既定)。
 * gulim / simsun などは、コメントアートの字幅を合わせるために使われるので変えない
 */
function customFonts(fontFamily: string): BaseConfig['fonts'] | undefined {
  const family = fontFamily.trim();
  if (!family || family === COMMENT_FONT_FAMILY || !CSS.supports('font-family', family)) return undefined;
  const { initConfig, config } = NiconiComments.internal.definition;
  initConfig.initConfig();
  const { fonts } = config.defaultConfig;
  const { defont } = fonts.html5;
  return { ...fonts, html5: { ...fonts.html5, defont: { ...defont, font: `${family}, ${defont.font}` } } };
}

/** niconicomments 内部の描画アイテム (hitTest 用の最小限の形) */
interface HitItem {
  pos: { x: number; y: number };
  comment: { id: number; vpos: number; width: number; height: number; invisible?: boolean };
}

/** 中身が同じコメントか */
function isSameComment(a: NNDDREComment, b: NNDDREComment): boolean {
  if (a === b) return true;
  const keys = Object.keys(a) as (keyof NNDDREComment)[];
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

/** next が prev の末尾にコメントを足しただけの配列か */
function isAppended(prev: NNDDREComment[], next: NNDDREComment[]): boolean {
  return prev.length > 0 && next.length > prev.length && prev.every((c, i) => isSameComment(c, next[i]));
}

export class CommentRenderer {
  /**
   * アスペクト比維持のための基準仮想高さ (ライブラリ標準相当)。
   * コメントアート (CA) はこのグローバルスケールに乗じてテキスト幅に応じた
   * 追加補正がかかる仕組みのため、フォントサイズを画面比率と切り離して
   * 絶対固定にすると CA が画面からはみ出す。そのため常にウィンドウサイズに
   * 比例させ、アスペクト比の歪み (縦横不均一なスケール) だけを解消する。
   */
  private static readonly NORMAL_VIRTUAL_HEIGHT = 1080;
  /** addComments で、保持する件数よりこれだけ多くエンジンに溜まったら作り直す */
  private static readonly ENGINE_EXTRA_COMMENTS = 10_000;
  /** niconicomments 既定の commentDrawPadding (処理範囲外の片側の幅) */
  private static readonly DRAW_PADDING = 195;

  private container: HTMLElement;
  private canvas: HTMLCanvasElement;
  private video: HTMLVideoElement | null = null;
  private nc: NiconiComments | null = null;
  private comments: NNDDREComment[] = [];
  private config: CommentRenderConfig = { ...DEFAULT_RENDER_CONFIG };
  private rafId: number | null = null;
  private lastVpos = -1;
  private lastW = 0;
  private lastH = 0;
  /** devicePixelRatio 適用後の実際の canvas 描画バッファサイズ (物理px) */
  private lastPhysicalW = 0;
  private lastPhysicalH = 0;
  private rebuildSeq = 0;
  /** 今のエンジンに渡したコメントの件数。エンジンからは取り除けないので、増えすぎたら作り直す */
  private engineCommentCount = 0;
  /** 生放送用: video.currentTime の代わりに描画位置 (1/100秒) を返す関数 */
  private vposProvider: (() => number) | null = null;
  /** 自分のユーザーID。一致する (非184の) コメントを黄色い枠で囲む */
  private myUserId: string | null = null;
  /** 自分のコメントの目印 (`no-vpos`)。タイムラインの描画アイテムとの照合に使う */
  private mineKeys = new Set<string>();
  /** 自分のコメントの枠を描く 2D canvas (コメント本体は WebGL2 なので別 canvas に描く) */
  private markCanvas: HTMLCanvasElement | null = null;
  /** デバッグ表示用: tick 1回 (drawCanvas + 目印描画) の CPU 側所要時間の集計。getDebugStats で取り出すたびにリセット */
  private tickStat = { sumMs: 0, maxMs: 0, count: 0 };

  /**
   * @param container コメント canvas を配置するコンテナ要素。
   *   CommentRenderer が内部で `<canvas>` を生成・差し替えして管理する。
   *   React 側は canvas を直接 ref せず、この div のみを描画する。
   */
  constructor(container: HTMLElement) {
    this.container = container;
    // StrictMode の再マウント等で前回の canvas が残っていれば除去する
    container.querySelectorAll('canvas').forEach((c) => c.remove());
    this.canvas = this.newCanvasElement();
    container.appendChild(this.canvas);
  }

  private static mineKey(no: number, vpos: number): string {
    return `${no}-${vpos}`;
  }

  /** 自分が投稿した 184 コメントから分かった、自分の匿名ユーザーID (生放送) */
  private myAnonymousIds = new Set<string>();

  private isMine(c: NNDDREComment): boolean {
    if (c.isMine) return true;
    if (c.isAnonymity) return this.myAnonymousIds.has(c.userId);
    return this.myUserId !== null && c.userId === this.myUserId;
  }

  /** 自分の匿名ユーザーIDを覚え、既に読み込んだコメントにも枠を付ける */
  addMyAnonymousId(id: string): void {
    if (!id || this.myAnonymousIds.has(id)) return;
    this.myAnonymousIds.add(id);
    this.mineKeys.clear();
    this.rememberMine(this.comments);
  }

  private rememberMine(comments: NNDDREComment[]): void {
    for (const c of comments) {
      if (this.isMine(c)) this.mineKeys.add(CommentRenderer.mineKey(c.no, Math.floor(c.vposMs / 10)));
    }
  }

  /** 自分のユーザーIDを設定する (null で枠表示なし) */
  setMyUserId(id: string | null): void {
    this.myUserId = id;
    this.mineKeys.clear();
    this.rememberMine(this.comments);
    if (id === null && this.myAnonymousIds.size === 0) this.clearMarks();
  }

  private clearMarks(): void {
    const c = this.markCanvas;
    if (c) c.getContext('2d')?.clearRect(0, 0, c.width, c.height);
  }

  /** 画面に出ている自分のコメントを黄色い枠で囲む */
  private drawMarks(vpos: number): void {
    if (this.mineKeys.size === 0 || !this.nc) {
      this.clearMarks();
      return;
    }
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (w <= 0 || h <= 0) return;
    let mark = this.markCanvas;
    if (!mark || !mark.isConnected) {
      mark = document.createElement('canvas');
      mark.className = 'absolute inset-0 w-full h-full pointer-events-none';
      this.container.appendChild(mark);
      this.markCanvas = mark;
    }
    if (mark.width !== w || mark.height !== h) {
      mark.width = w;
      mark.height = h;
    }
    mark.style.opacity = String(this.config.opacity);
    mark.style.visibility = this.config.enabled ? 'visible' : 'hidden';
    const ctx = mark.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    try {
      const timeline = (this.nc as unknown as { timeline?: Record<number, HitItem[] | undefined> }).timeline;
      const items = timeline?.[Math.floor(vpos)];
      if (!items) return;
      // 仮想キャンバス (高さ NORMAL_VIRTUAL_HEIGHT) → 実 canvas の倍率
      const scale = h / CommentRenderer.NORMAL_VIRTUAL_HEIGHT;
      ctx.strokeStyle = '#ffff00';
      ctx.lineWidth = Math.max(2, 2 * scale);
      for (const it of items) {
        const c = it?.comment;
        if (!it || !c || c.invisible) continue;
        if (!this.mineKeys.has(CommentRenderer.mineKey(c.id, c.vpos))) continue;
        const pad = 4 * scale;
        // 文字の上には行間の余白があるので、上辺だけ下げる (下辺は pad のまま)
        const topTrim = 8 * scale;
        ctx.strokeRect(
          it.pos.x * scale - pad,
          it.pos.y * scale - pad + topTrim,
          c.width * scale + pad * 2,
          c.height * scale + pad * 2 - topTrim
        );
      }
    } catch {
      /* 内部構造の差異は無視 (枠が出ないだけ) */
    }
  }

  /** コンテナ内に配置する新しい canvas 要素を生成する (DOM 追加はしない) */
  private newCanvasElement(): HTMLCanvasElement {
    const c = document.createElement('canvas');
    c.className = 'absolute inset-0 w-full h-full';
    c.style.opacity = String(this.config.opacity);
    c.style.visibility = this.config.enabled ? 'visible' : 'hidden';
    return c;
  }

  /**
   * 現在の canvas を新しい canvas に差し替える。
   *
   * NiconiComments (WebGL2Renderer) の destroy() は
   * `WEBGL_lose_context.loseContext()` で GL コンテキストを明示的にロストさせる。
   * ロストしたコンテキストは restoreContext() を呼ぶまで自動復元されず、
   * 同じ canvas で getContext('webgl2') を呼んでもロスト済みの古いコンテキストが
   * 返るため、続くシェーダーコンパイルが `Shader compile: null` で失敗する。
   * そこで destroy() 済み canvas は二度と再利用せず、常に真新しい canvas を
   * NiconiComments に渡すことで WebGL2 を確実に初期化させる。
   */
  private swapToFreshCanvas(): void {
    const fresh = this.newCanvasElement();
    fresh.width = this.lastPhysicalW > 0 ? this.lastPhysicalW : this.canvas.width;
    fresh.height = this.lastPhysicalH > 0 ? this.lastPhysicalH : this.canvas.height;
    this.container.appendChild(fresh);
    this.canvas.remove();
    this.canvas = fresh;
  }

  setConfig(cfg: Partial<CommentRenderConfig>): void {
    const prev = this.config;
    this.config = { ...this.config, ...cfg };

    // opacity は canvas の CSS スタイルで適用
    this.canvas.style.opacity = String(this.config.opacity);

    // enabled / NG が変化したらエンジン再起動 (既に流れる予定のコメントへも NG を反映するため)
    const ngChanged =
      prev.ngList !== this.config.ngList ||
      prev.ngStrength !== this.config.ngStrength ||
      prev.permitOnly !== this.config.permitOnly;
    // エンジンの生成時にしか渡せない設定
    const engineChanged = ENGINE_CONFIG_KEYS.some((k) => prev[k] !== this.config[k]);
    // on/off だけの切替はエンジンを作り直さず canvas の表示切替で済ませる (作り直すとちらつく)
    this.canvas.style.visibility = this.config.enabled ? 'visible' : 'hidden';
    const needsEngine = this.config.enabled && !this.nc;
    if (ngChanged || engineChanged || (prev.enabled !== this.config.enabled && needsEngine)) {
      if (this.video) {
        this.rebuildEngine();
      }
    }
  }

  /** 表示対象のコメント一覧をセット */
  setComments(comments: NNDDREComment[]): void {
    if (comments === this.comments) return; // 同一参照 → スキップ
    // 末尾に足されただけ (コメントの投稿) なら、エンジンを作り直さずに足す (作り直すと画面がちらつく)
    if (this.video && this.nc && isAppended(this.comments, comments)) {
      const added = comments.slice(this.comments.length);
      this.comments = comments;
      this.rememberMine(added);
      this.engineCommentCount += added.length;
      const formatted = this.toFormattedComments(this.filterComments(added));
      if (formatted.length > 0) {
        this.nc.addComments(...formatted);
        // 一時停止中は位置が変わらず描き直されないので、ここで描く
        this.nc.drawCanvas(this.currentVpos(this.video), true);
      }
      return;
    }
    this.comments = comments;
    this.mineKeys.clear();
    this.rememberMine(comments);
    if (this.video) {
      this.rebuildEngine();
    }
  }

  /**
   * 描画位置の取得元を差し替える (生放送用)。
   * 生放送の HLS は currentTime が番組の経過時間と一致しないため、
   * 呼び出し側で番組基準時刻からの経過時間を計算して渡す。null で video.currentTime に戻す。
   */
  setVposProvider(fn: (() => number) | null): void {
    this.vposProvider = fn;
  }

  /**
   * コメントを追加する (生放送用)。setComments と違いエンジンを作り直さない。
   * ただし、エンジン内のコメントが保持する件数を大きく超えたら、古い分を捨てるために作り直す。
   * @param keepLast 保持するコメント数の上限 (リサイズ等での再構築時に使う分)
   */
  addComments(comments: NNDDREComment[], keepLast = 5000): void {
    if (comments.length === 0) return;
    const merged = [...this.comments, ...comments];
    this.comments = merged.length > keepLast ? merged.slice(merged.length - keepLast) : merged;
    this.rememberMine(comments);
    // エンジン未生成 (再構築待ち) の場合は生成時に this.comments ごと読み込まれる
    if (this.nc) {
      this.engineCommentCount += comments.length;
      if (this.engineCommentCount > keepLast + CommentRenderer.ENGINE_EXTRA_COMMENTS) {
        this.rebuildEngine();
        return;
      }
      const formatted = this.toFormattedComments(this.filterComments(comments));
      if (formatted.length > 0) this.nc.addComments(...formatted);
    }
  }

  private currentVpos(video: HTMLVideoElement): number {
    return this.vposProvider ? this.vposProvider() : video.currentTime * 100;
  }

  /** 描画開始 */
  start(video: HTMLVideoElement): void {
    this.stop();
    this.video = video;
    this.rebuildEngine();
    const loop = (): void => {
      this.tick();
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  /** 描画停止 */
  stop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.rebuildSeq++; // 待機中の rebuildEngine RAF コールバックを無効化
    this.nc?.destroy();
    this.nc = null;
    this.video = null;
    this.lastVpos = -1;
    this.clearCanvas();
    this.clearMarks();
  }

  /** seek されたら呼ぶ */
  onSeek(): void {
    if (this.video && this.nc) {
      const vpos = this.currentVpos(this.video);
      this.nc.drawCanvas(vpos, true);
      this.lastVpos = vpos;
      this.drawMarks(vpos);
    }
  }

  /** Canvas サイズ変更時に呼ぶ */
  onResize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    const w = Math.round(width);
    const h = Math.round(height);
    // サイズが変わっていなければ rebuild 不要
    if (w === this.lastW && h === this.lastH) return;
    this.lastW = w;
    this.lastH = h;
    // CSS px のみで canvas 解像度を決めると HiDPI 環境で実解像度不足になり、
    // フルスクリーート等で拡大表示された際に文字・縁取りが滲んで太く見える。
    // devicePixelRatio を乗算し物理ピクセル解像度で描画する。
    const dpr = window.devicePixelRatio || 1;
    this.lastPhysicalW = Math.round(w * dpr);
    this.lastPhysicalH = Math.round(h * dpr);
    this.canvas.width = this.lastPhysicalW;
    this.canvas.height = this.lastPhysicalH;
    // NiconiComments はコンストラクタ時にスケールを計算するため再生成が必要
    if (this.video) {
      this.rebuildEngine();
    }
  }

  // -----------------------------------------------------------------------

  /**
   * NiconiComments インスタンスを (再) 生成する。
   * コメントデータ・設定・キャンバスサイズが変わったときに呼ぶ。
   */
  private rebuildEngine(): void {
    this.nc?.destroy();
    this.nc = null;
    this.lastVpos = -1;

    if (!this.config.enabled) {
      // destroy() 済みの canvas は GL コンテキストがロスト状態で白く残るため、
      // 空の新しい canvas に差し替えて消す
      this.rebuildSeq++; // 待機中の createEngine を無効化
      this.swapToFreshCanvas();
      return;
    }

    // 複数のトリガ (setComments/setConfig/onResize) が同一フレーム内で連続して
    // 呼ばれても canvas 差し替えとエンジン生成を1回にまとめるため、RAF で遅延し
    // rebuildSeq で最後の1回だけ実行する。
    const seq = ++this.rebuildSeq;
    requestAnimationFrame(() => {
      if (seq !== this.rebuildSeq) return; // 待機中により新しい rebuild が来ていれば破棄
      this.createEngine();
    });
  }

  private createEngine(): void {
    // 直前の destroy() で loseContext 済みの canvas は再利用不可。
    // 毎回まっさらな canvas に差し替えてから NiconiComments を生成する。
    this.swapToFreshCanvas();

    // Canvas サイズが未確定の場合は getBoundingClientRect() で補完、
    // それでも 0 なら ResizeObserver の発火を待つ
    if (this.canvas.width <= 0 || this.canvas.height <= 0) {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const dpr = window.devicePixelRatio || 1;
        this.lastPhysicalW = Math.round(rect.width * dpr);
        this.lastPhysicalH = Math.round(rect.height * dpr);
        this.canvas.width = this.lastPhysicalW;
        this.canvas.height = this.lastPhysicalH;
      } else {
        return; // レイアウト未確定 — onResize() で再呼び出しされる
      }
    }

    const formatted = this.toFormattedComments(
      this.filterComments(this.comments)
    );
    this.engineCommentCount = this.comments.length;

    // dropShadow=false → contextStrokeOpacity=0 (縁取り非表示)
    // outlineIntensity: 'light'=0.075 / 'normal'=0.3
    const strokeOpacity = !this.config.dropShadow
      ? 0
      : this.config.outlineIntensity === 'normal' ? 0.3 : 0.075;

    // ライブラリ内部は setScale(rendererSize.width / canvasWidth, rendererSize.height / canvasHeight)
    // で横方向・縦方向を個別にスケールする。canvasWidth/canvasHeight のアスペクト比が
    // 実際の canvas と食い違うと scaleX ≠ scaleY になり文字が縦横不均一に歪むため、
    // 実アスペクト比を保った仮想サイズを渡す (NORMAL_VIRTUAL_HEIGHT 基準)。
    const aspect = this.canvas.width / this.canvas.height;
    const virtualHeight = CommentRenderer.NORMAL_VIRTUAL_HEIGHT;
    const virtualWidth = virtualHeight * aspect;

    this.nc = new NiconiComments(this.canvas, formatted, {
      format: 'formatted',
      // flash モード: Flash 時代の全コマンド (full/ender/AA 等) に対応
      mode: 'flash',
      // video は渡さない (映像は別 <video> 要素で描画済み)
      video: undefined,
      // 遅延レイアウト: 初期化コストを下げる
      lazy: true,
      // CA 保護: 同時刻コメントアートを専用レイヤーに分離
      keepCA: this.config.keepCA,
      // 全コメントのサイズ倍率 (別レイヤーに分けたコメントアートには掛からない)
      scale: this.config.sizeScale,
      config: {
        fonts: customFonts(this.config.fontFamily),
        // 文字縁取り設定
        contextStrokeOpacity: strokeOpacity,
        canvasWidth: virtualWidth,
        canvasHeight: virtualHeight,
        // 流れコメントの出現位置は commentDrawPadding + commentDrawRange (既定 195 + 1530 = 1725)。
        // 幅 1920 固定の前提なので、仮想幅が 1920 以上 (全画面等) だと右端より内側から出現してしまう。
        // 出現位置が仮想幅の右端 (画面外) になるよう、範囲と当たり判定の右端を仮想幅に合わせる
        commentDrawPadding: CommentRenderer.DRAW_PADDING,
        commentDrawRange: virtualWidth - CommentRenderer.DRAW_PADDING,
        collisionRange: { left: 235, right: virtualWidth - 235 }
      }
    });

    this.canvas.style.opacity = String(this.config.opacity);
  }

  /**
   * 画面上の座標 (clientX/Y) にある流れているコメントを返す。無ければ null。
   * niconicomments は公開の当たり判定 API を持たないため、内部の timeline と描画位置 (pos) を読む
   * (v0.3.1 で確認。内部構造が変わったら null を返すだけで他は壊れない)。
   */
  hitTest(clientX: number, clientY: number): NNDDREComment | null {
    if (!this.nc || !this.video) return null;
    try {
      const rect = this.canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      // 仮想キャンバス (高さ NORMAL_VIRTUAL_HEIGHT) 座標へ換算
      const scale = CommentRenderer.NORMAL_VIRTUAL_HEIGHT / rect.height;
      const x = (clientX - rect.left) * scale;
      const y = (clientY - rect.top) * scale;
      const vpos = Math.floor(this.currentVpos(this.video));
      const timeline = (this.nc as unknown as { timeline?: Record<number, HitItem[] | undefined> }).timeline;
      const items = timeline?.[vpos];
      if (!items) return null;
      const tol = 6;
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        const c = it?.comment;
        if (!it || !c || c.invisible) continue;
        if (
          x >= it.pos.x - tol && x <= it.pos.x + c.width + tol &&
          y >= it.pos.y - tol && y <= it.pos.y + c.height + tol
        ) {
          return (
            this.comments.find((m) => m.no === c.id && Math.floor(m.vposMs / 10) === c.vpos) ??
            this.comments.find((m) => m.no === c.id) ??
            null
          );
        }
      }
    } catch {
      /* 内部構造の差異は無視 */
    }
    return null;
  }

  private tick(): void {
    if (!this.config.enabled) {
      // 非表示中は描画を止める (再表示時に現在位置から描き直す)
      this.clearMarks();
      return;
    }
    if (!this.video || !this.nc) {
      if (!this.config.enabled) this.clearCanvas();
      return;
    }
    const t0 = performance.now();
    const vpos = this.currentVpos(this.video);
    this.nc.drawCanvas(vpos);
    this.lastVpos = vpos;
    this.drawMarks(vpos);
    const ms = performance.now() - t0;
    this.tickStat.sumMs += ms;
    if (ms > this.tickStat.maxMs) this.tickStat.maxMs = ms;
    this.tickStat.count++;
  }

  /**
   * デバッグ表示用の統計を返し、tick 時間の集計をリセットする。
   * tickMs は CPU 側の所要時間のみ (GPU の描画待ちは含まない)。
   */
  getDebugStats(): {
    tickAvgMs: number;
    tickMaxMs: number;
    ticks: number;
    canvasW: number;
    canvasH: number;
    cssW: number;
    cssH: number;
    commentCount: number;
  } {
    const { sumMs, maxMs, count } = this.tickStat;
    this.tickStat = { sumMs: 0, maxMs: 0, count: 0 };
    return {
      tickAvgMs: count > 0 ? sumMs / count : 0,
      tickMaxMs: maxMs,
      ticks: count,
      canvasW: this.canvas.width,
      canvasH: this.canvas.height,
      cssW: this.lastW,
      cssH: this.lastH,
      commentCount: this.comments.length
    };
  }

  /**
   * NNDDREComment[] → FormattedComment[]
   * vpos = vposMs / 10 (1/100秒単位)
   * mail = スペース区切りコマンド → string[]
   */
  private toFormattedComments(comments: NNDDREComment[]): FormattedComment[] {
    const userMap = new Map<string, number>();
    const { showSecNaka } = this.config;
    return comments.map((c) => {
      let userId = userMap.get(c.userId);
      if (userId === undefined) {
        userId = userMap.size;
        userMap.set(c.userId, userId);
      }
      const mail = c.mail ? c.mail.split(/\s+/).filter(Boolean) : [];
      // 流れるコメントの表示時間。ニコスクリプト (@ で始まる本文) では @秒数 が別の意味になるので付けない
      if (
        showSecNaka !== DEFAULT_RENDER_CONFIG.showSecNaka &&
        !/^[@＠]/.test(c.text) &&
        !mail.some((m) => DURATION_COMMAND.test(m) || /^(ue|shita)$/i.test(m))
      ) {
        mail.push(`@${showSecNaka}`);
      }
      return {
        id: c.no,
        vpos: Math.floor(c.vposMs / 10),
        content: c.text,
        date: c.date,
        date_usec: 0,
        // 投稿者コメント扱いにしないとニコスクリプト (@コメント禁止 等) が通常コメントとして流れる
        // fork は 'owner' (ストリーミング) / '1' (ローカルXML)
        owner: c.fork === 'owner' || c.fork === '1',
        premium: c.isPremium,
        mail,
        user_id: userId,
        layer: -1,
        is_my_post: false
      } satisfies FormattedComment;
    });
  }

  private compiledNgCache: { source: NgListItem[]; compiled: CompiledNg[] } | null = null;

  private compiledNgFor(ngList: NgListItem[]): CompiledNg[] {
    if (this.compiledNgCache?.source !== ngList) {
      this.compiledNgCache = { source: ngList, compiled: compileNgList(ngList) };
    }
    return this.compiledNgCache.compiled;
  }

  /** NGリストで除外 */
  private filterComments(comments: NNDDREComment[]): NNDDREComment[] {
    const strength = this.config.ngStrength ?? 'medium';
    const compiledNg = this.compiledNgFor(this.config.ngList);
    const spamUserIds = strength === 'strong' ? detectSpamUsers(comments) : null;
    return comments.filter((c) => {
      if (!c.isShow) return false;
      if (isSpamComment(c, spamUserIds)) return false;
      return !matchesNg(c, compiledNg, strength, this.config.permitOnly ?? false);
    });
  }

  /**
   * canvas.getContext('2d') は呼ばない — 一度でも呼ぶとその canvas は
   * 以後 'webgl2' コンテキストを取得できなくなる (ブラウザ仕様上、同一
   * canvas 要素で異なる種類のコンテキストは共存不可)。width の自己代入は
   * getContext を呼ばずに canvas の内容を全クリアできる。
   */
  private clearCanvas(): void {
    this.canvas.width = this.canvas.width;
  }
}
