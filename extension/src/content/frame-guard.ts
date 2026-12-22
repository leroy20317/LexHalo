const BLOCKED_DOMAINS = [
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'adnxs.com',
  'pubmatic.com',
  'openx.net',
  'rubiconproject.com',
  'criteo.com',
  'taboola.com',
  'outbrain.com',
  'amazon-adsystem.com',
  'imasdk.googleapis.com',
  'js.stripe.com',
  'challenges.cloudflare.com',
  'hcaptcha.com',
  'recaptcha.net',
];

/** 识别广告、支付、人机验证等不需要翻译注入的受限框架地址。 */
export function isBlockedFrameUrl(href: string): boolean {
  if (!href) return false;
  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return false;
  }
  if (parsed.pathname.toLowerCase().includes('/cdn-cgi/challenge-platform/')) {
    return true;
  }
  const host = parsed.hostname.toLowerCase();
  return BLOCKED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** 识别已完成加载但宽高不超过 1px 的隐藏子框架。 */
export function isTinyHiddenSubframe(win: Window = window): boolean {
  try {
    if (win.top === win) return false;
  } catch {
    // 跨源子框架继续向下检查尺寸。
  }
  if (win.document?.readyState === 'loading') return false;
  try {
    const frame = win.frameElement;
    if (frame && (frame.clientWidth <= 1 || frame.clientHeight <= 1)) return true;
  } catch {
    // 跨源子框架无法访问 frameElement，改用视口尺寸判断。
  }
  return win.innerWidth <= 1 || win.innerHeight <= 1;
}

export function shouldSkipFrame(win: Window = window): boolean {
  return isBlockedFrameUrl(win.location?.href ?? '') || isTinyHiddenSubframe(win);
}
