/**
 * 透明视频交接。先让后台槽真正播放，首帧送到合成器后一次性换前台。
 * 旧窗口被遮挡时浏览器可能不派发帧回调，play 成功后用短超时兜底。
 */
export function startDecodedVideo(el: HTMLVideoElement, ready: () => void, rejected: () => void): () => void {
  // Chromium 会跳过完全透明的视频层，即使首帧回调到了，切换时仍可能先画一帧空白。
  // 只在预热时让合成器保留新层，混合权重低于 8 位通道半个色阶。交接或取消即恢复。
  const style = el.style;
  const previousOpacity = style?.opacity ?? '';
  const warmOpacity = '0.001';
  if (style) style.opacity = warmOpacity;
  let settled = false;
  let playing = false;
  let frame: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let painted = typeof el.requestVideoFrameCallback !== 'function';
  const cancel = (): void => {
    if (settled) return;
    settled = true;
    if (style?.opacity === warmOpacity) style.opacity = previousOpacity;
    if (frame !== undefined) el.cancelVideoFrameCallback(frame);
    if (timer !== undefined) clearTimeout(timer);
  };
  const commit = (): void => {
    if (!settled && playing && painted) {
      cancel();
      ready();
    }
  };
  if (!painted) {
    frame = el.requestVideoFrameCallback(() => {
      frame = undefined;
      painted = true;
      commit();
    });
  }
  void el.play().then(
    () => {
      if (settled) return;
      playing = true;
      if (painted) commit();
      else
        timer = setTimeout(() => {
          painted = true;
          commit();
        }, 90);
    },
    () => {
      if (settled) return;
      cancel();
      rejected();
    },
  );
  return cancel;
}

/** 释放媒体管线，不能把空字符串赋给 src，否则浏览器会请求当前文档。 */
export function releaseVideo(el: HTMLVideoElement | null): void {
  if (!el) return;
  el.onended = null;
  el.onerror = null;
  el.pause();
  if (el.hasAttribute('src')) {
    el.removeAttribute('src');
    el.load();
  }
}
