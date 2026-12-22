import { RefreshCw } from 'lucide-react';
import { Button, SectionCard, SectionHeader, StatusBadge } from '../../components/ui';

export interface PermissionsPanelProps {
  isDesktop: boolean;
  screenCapturePerm: 'granted' | 'denied';
  accessibilityPerm: 'granted' | 'denied';
  onRequestScreenCapture: () => void;
  onRequestAccessibility: () => void;
  onReopenPrivacySettings: (kind: 'screen_capture' | 'accessibility') => void;
  onRefreshPermissions: () => void;
}

export function PermissionsPanel({
  isDesktop,
  screenCapturePerm,
  accessibilityPerm,
  onRequestScreenCapture,
  onRequestAccessibility,
  onReopenPrivacySettings,
  onRefreshPermissions,
}: PermissionsPanelProps) {
  return (
    <div id="screen-settings-perms" data-screen="settings-perms" className="space-y-4">
      <SectionHeader title="系统权限" description="截图使用屏幕录制，划词使用辅助功能。" />

      <SectionCard className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <span className="text-xs font-bold text-ink">屏幕录制权限 (Screen Capture)</span>
            <p className="m-0 mt-0.5 text-[11px] text-ink-secondary">框选截图时使用</p>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <StatusBadge tone={screenCapturePerm === 'granted' ? 'local' : 'danger'}>
              {screenCapturePerm === 'granted' ? '✓ 已授权' : '❌ 未授权 / 权限不足'}
            </StatusBadge>
            {screenCapturePerm !== 'granted' ? (
              <Button
                variant="ghost"
                size="sm"
                onPress={onRequestScreenCapture}
                className="rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                授权
              </Button>
            ) : null}
            {isDesktop ? (
              <Button
                variant="ghost"
                size="sm"
                onPress={() => onReopenPrivacySettings('screen_capture')}
                className="rounded-lg border border-hairline-strong bg-surface px-2.5 py-1 text-xs font-semibold text-ink hover:bg-subtle"
              >
                重新授权
              </Button>
            ) : null}
          </div>
        </div>

        <div className="border-t border-hairline" />

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <span className="text-xs font-bold text-ink">辅助功能权限 (Accessibility)</span>
            <p className="m-0 mt-0.5 text-[11px] text-ink-secondary">划词翻译时使用</p>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <StatusBadge tone={accessibilityPerm === 'granted' ? 'local' : 'danger'}>
              {accessibilityPerm === 'granted' ? '✓ 已授权' : '❌ 未授权'}
            </StatusBadge>
            {accessibilityPerm !== 'granted' ? (
              <Button
                variant="ghost"
                size="sm"
                onPress={onRequestAccessibility}
                className="rounded-lg bg-accent px-2.5 py-1 text-xs font-semibold text-accent-fg hover:bg-accent-hover"
              >
                授权
              </Button>
            ) : null}
            {isDesktop ? (
              <Button
                variant="ghost"
                size="sm"
                onPress={() => onReopenPrivacySettings('accessibility')}
                className="rounded-lg border border-hairline-strong bg-surface px-2.5 py-1 text-xs font-semibold text-ink hover:bg-subtle"
              >
                重新授权
              </Button>
            ) : null}
          </div>
        </div>

        <div className="pt-1">
          <Button
            variant="ghost"
            size="sm"
            onPress={onRefreshPermissions}
            className="flex items-center gap-1.5 rounded-lg border border-hairline-strong bg-surface-2 px-3 py-1.5 text-xs font-semibold text-ink hover:bg-subtle"
          >
            <RefreshCw size={13} />
            重新检测所有权限
          </Button>
        </div>
      </SectionCard>
    </div>
  );
}

export interface UpdateDownloadProgressInfo {
  stage: 'downloading' | 'verifying' | 'installing';
  downloaded: number;
  total?: number | null;
  percent?: number | null;
}

export interface AboutPanelProps {
  brandIconUrl: string;
  displayVersion: string;
  updateChecking: boolean;
  updateCancelling: boolean;
  updateInstalling?: boolean;
  canAutoInstall?: boolean;
  downloadProgress?: UpdateDownloadProgressInfo | null;
  canOpenRelease: boolean;
  openingRelease: boolean;
  updateFeedback: string | null;
  releaseFeedback: string | null;
  onCheckUpdate: () => void;
  onCancelUpdate: () => void;
  onDownloadAndInstall?: () => void;
  onOpenReleasePage: () => void;
  onCopyDiagnostics: () => void;
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AboutPanel({
  brandIconUrl,
  displayVersion,
  updateChecking,
  updateCancelling,
  updateInstalling = false,
  canAutoInstall = false,
  downloadProgress = null,
  canOpenRelease,
  openingRelease,
  updateFeedback,
  releaseFeedback,
  onCheckUpdate,
  onCancelUpdate,
  onDownloadAndInstall,
  onOpenReleasePage,
  onCopyDiagnostics,
}: AboutPanelProps) {
  const installButtonLabel = updateInstalling
    ? downloadProgress?.stage === 'verifying'
      ? '正在校验…'
      : downloadProgress?.stage === 'installing'
        ? '正在安装并重启…'
        : downloadProgress?.percent != null
          ? `正在下载 ${downloadProgress.percent}%`
          : '正在下载…'
    : '立即更新';

  return (
    <div id="screen-settings-about" data-screen="settings-about" className="space-y-4">
      <SectionHeader title="关于" description="应用版本、更新检查与诊断信息。" />
      <SectionCard padded={false} className="px-6 py-8">
        <div className="flex flex-col items-center text-center">
          <img
            src={brandIconUrl}
            alt=""
            className="size-16 shrink-0 rounded-2xl"
            draggable={false}
          />
          <h3 className="mt-4 text-lg font-bold text-ink">LexHalo</h3>
          <p className="mt-1 font-mono text-sm text-ink-secondary tabular-nums">
            版本 {displayVersion}
          </p>
          <div className="mt-3 flex flex-col items-center gap-2">
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                aria-label="检查更新"
                isDisabled={updateChecking || updateCancelling || updateInstalling}
                onPress={onCheckUpdate}
                className="h-8 rounded-lg border border-hairline-strong px-3 text-xs text-ink hover:bg-subtle"
              >
                {updateChecking ? '正在检查…' : '检查更新'}
              </Button>
              {canAutoInstall && onDownloadAndInstall && !updateChecking ? (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label="立即更新"
                  isDisabled={updateInstalling || updateCancelling || openingRelease}
                  onPress={onDownloadAndInstall}
                  className="h-8 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-60"
                >
                  {installButtonLabel}
                </Button>
              ) : null}
              {updateChecking || (updateInstalling && downloadProgress?.stage !== 'installing') ? (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={updateInstalling ? '取消下载更新' : '取消检查更新'}
                  onPress={onCancelUpdate}
                  className="h-8 rounded-lg border border-hairline px-3 text-xs text-ink-secondary hover:bg-subtle"
                >
                  取消
                </Button>
              ) : null}
              {canOpenRelease && !updateChecking ? (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label="打开发布页"
                  isDisabled={
                    openingRelease || updateChecking || updateCancelling || updateInstalling
                  }
                  onPress={onOpenReleasePage}
                  className={
                    canAutoInstall
                      ? 'h-8 rounded-lg border border-hairline-strong px-3 text-xs text-ink-secondary hover:bg-subtle hover:text-ink'
                      : 'h-8 rounded-lg border border-accent/30 bg-accent-soft px-3 text-xs font-semibold text-accent-ink hover:opacity-90'
                  }
                >
                  {openingRelease ? '正在打开…' : '打开发布页'}
                </Button>
              ) : null}
            </div>
            {updateInstalling && downloadProgress ? (
              <div className="mt-1 flex w-60 flex-col gap-1" data-testid="update-download-progress">
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle">
                  <div
                    className="h-full rounded-full bg-accent transition-[width] duration-150"
                    style={{ width: `${downloadProgress.percent ?? 100}%` }}
                  />
                </div>
                <p className="font-mono text-[11px] text-ink-muted tabular-nums">
                  {downloadProgress.stage === 'verifying'
                    ? '正在校验安装包完整性…'
                    : downloadProgress.stage === 'installing'
                      ? '正在替换应用并重启…'
                      : downloadProgress.total
                        ? `${formatMegabytes(downloadProgress.downloaded)} / ${formatMegabytes(downloadProgress.total)}`
                        : formatMegabytes(downloadProgress.downloaded)}
                </p>
              </div>
            ) : null}
            {updateFeedback ? (
              <p
                className="text-xs text-ink-secondary"
                aria-live="polite"
                data-testid="update-feedback"
              >
                {updateFeedback}
              </p>
            ) : null}
            {releaseFeedback ? (
              <p
                className="text-xs text-ink-muted"
                aria-live="polite"
                data-testid="release-feedback"
              >
                {releaseFeedback}
              </p>
            ) : null}
          </div>
          <p className="mt-3 max-w-xs text-sm text-ink-secondary">划词或截图，直接翻译。</p>
          <Button
            variant="ghost"
            size="sm"
            aria-label="复制诊断信息"
            onPress={onCopyDiagnostics}
            className="mt-6 h-8 rounded-lg px-3 text-xs text-ink-muted hover:bg-subtle hover:text-ink"
          >
            复制诊断信息
          </Button>
        </div>
      </SectionCard>
    </div>
  );
}
