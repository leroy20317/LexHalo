import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  Button,
  CompactSwitch,
  ConfirmDialog,
  Input,
  Label,
  SectionHeader,
  TextField,
} from '../../components/ui';
import { loadDesktopSettings, saveDesktopSettings } from '../../desktop/desktopSettings';
import { isDesktopProduct } from '../../desktop/productShell';
import { api, errorMessage } from '../../services/client';
import type {
  BackupInspectResult,
  TranslationCacheConfig,
  TranslationCacheStatus,
  WebDavConfig,
  WebDavConflict,
  WebDavInspectResult,
} from '../../types/data';
import type { VocabItem } from '../../types/vocab';
import { VocabExportPanel } from '../vocab/VocabExportPanel';

export interface DataManagementPageProps {
  vocabItems?: VocabItem[];
  initialTab?: 'backup' | 'vocab';
}

function desktopOnlyMessage() {
  return '请在桌面应用中使用导入导出和同步。';
}

function historyRestoreNotice(backup: BackupInspectResult | null | undefined): string {
  return backup?.manifest.includes.history
    ? `备份包含 ${backup.manifest.summary.historyCount} 条历史记录（含收藏），恢复会替换本机全部历史与收藏。`
    : '备份不含历史与收藏，本机记录会保留。';
}

function conflictBadgeText(conflict: WebDavConflict): string {
  switch (conflict) {
    case 'none':
      return '与本地一致';
    case 'remote-only':
      return '云端独有';
    case 'remote-newer':
      return '云端较新';
    case 'local-newer':
      return '本地较新';
    case 'both-changed':
      return '双端均修改';
    case 'incompatible':
      return '版本不兼容';
  }
}

export function DataManagementPage({
  vocabItems = [],
  initialTab = 'backup',
}: DataManagementPageProps) {
  const [activeSection, setActiveSection] = useState<'backup' | 'vocab'>(initialTab);

  // 本机备份状态
  const [includeHistory, setIncludeHistory] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupNotice, setBackupNotice] = useState('');
  const [backupError, setBackupError] = useState('');
  const [inspect, setInspect] = useState<BackupInspectResult | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);

  // 翻译缓存状态
  const [cacheConfig, setCacheConfig] = useState<TranslationCacheConfig>({
    enabled: false,
    maxEntries: 500,
    ttlHours: 168,
  });
  const [cacheStatus, setCacheStatus] = useState<TranslationCacheStatus | null>(null);
  const [cacheBusy, setCacheBusy] = useState(false);
  const [cacheNotice, setCacheNotice] = useState('');
  const [cacheError, setCacheError] = useState('');

  // WebDAV 状态
  const [webdav, setWebdav] = useState<WebDavConfig>({
    url: '',
    username: '',
    password: '',
    remotePath: '/LexHalo/',
    includeHistory: false,
  });
  const [webdavBusy, setWebdavBusy] = useState(false);
  const [webdavNotice, setWebdavNotice] = useState('');
  const [webdavError, setWebdavError] = useState('');
  const [webdavInspect, setWebdavInspect] = useState<WebDavInspectResult | null>(null);
  const [confirmWebdavRestore, setConfirmWebdavRestore] = useState(false);
  const [confirmWebdavUpload, setConfirmWebdavUpload] = useState(false);
  const [pendingUploadInspect, setPendingUploadInspect] = useState<WebDavInspectResult | null>(
    null,
  );

  // 备份、同步与缓存操作互斥。
  const isDataBusy = backupBusy || webdavBusy || cacheBusy;

  useEffect(() => {
    if (!isDesktopProduct()) return;
    void api
      .getTranslationCacheStatus()
      .then((status) => {
        setCacheStatus(status);
        setCacheConfig({
          enabled: status.enabled,
          maxEntries: status.maxEntries,
          ttlHours: status.ttlHours,
        });
      })
      .catch(() => {});

    void loadDesktopSettings()
      .then((settings) => {
        const rawWebdav = (settings as { webdav?: Partial<WebDavConfig> }).webdav;
        if (rawWebdav && typeof rawWebdav === 'object') {
          setWebdav((prev) => ({
            ...prev,
            url: typeof rawWebdav.url === 'string' ? rawWebdav.url : prev.url,
            username: typeof rawWebdav.username === 'string' ? rawWebdav.username : prev.username,
            password: typeof rawWebdav.password === 'string' ? rawWebdav.password : prev.password,
            remotePath:
              typeof rawWebdav.remotePath === 'string' ? rawWebdav.remotePath : prev.remotePath,
            includeHistory:
              typeof rawWebdav.includeHistory === 'boolean'
                ? rawWebdav.includeHistory
                : prev.includeHistory,
          }));
        }
      })
      .catch(() => {});
  }, []);

  const persistWebdavConfig = async (currentWebdav: WebDavConfig) => {
    if (!isDesktopProduct()) return;
    try {
      const current = await loadDesktopSettings();
      await saveDesktopSettings({
        ...current,
        webdav: {
          url: currentWebdav.url.trim(),
          username: currentWebdav.username.trim(),
          password: currentWebdav.password,
          remotePath: currentWebdav.remotePath.trim(),
          includeHistory: currentWebdav.includeHistory,
        },
      } as Parameters<typeof saveDesktopSettings>[0]);
    } catch {
      // ignore
    }
  };

  // 本机备份处理函数
  const handleExportBackup = async () => {
    if (isDataBusy) return;
    setBackupBusy(true);
    setBackupError('');
    setBackupNotice('');
    try {
      if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
      const result = await api.exportBackupArchive(includeHistory);
      setBackupNotice(`已导出到 ${result.path}`);
    } catch (caught) {
      const message = errorMessage(caught);
      if (message === '已取消导出') setBackupNotice(message);
      else setBackupError(message);
    } finally {
      setBackupBusy(false);
    }
  };

  const handleInspectBackup = async () => {
    if (isDataBusy) return;
    setBackupBusy(true);
    setBackupError('');
    setBackupNotice('');
    try {
      if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
      const result = await api.inspectBackupArchive();
      setInspect(result);
      setBackupNotice(`已读取 ${result.path}`);
    } catch (caught) {
      const msg = errorMessage(caught);
      if (msg.includes('取消') || msg.toLowerCase().includes('cancel')) {
        setBackupNotice('已取消选择');
      } else {
        setBackupError(msg);
      }
    } finally {
      setBackupBusy(false);
    }
  };

  const handleConfirmRestore = async () => {
    if (!inspect || isDataBusy) return;
    setConfirmRestore(false);
    setBackupBusy(true);
    setBackupError('');
    setBackupNotice('');
    try {
      if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
      const result = await api.applyBackupArchive(inspect.path);
      const extra = result.missingCredentialIds.length
        ? `，${result.missingCredentialIds.length} 个服务需重录密钥`
        : '';
      setBackupNotice(`已恢复${extra}`);
      setInspect(null);
    } catch (caught) {
      setBackupError(errorMessage(caught));
    } finally {
      setBackupBusy(false);
    }
  };

  // 翻译缓存处理函数
  const handleToggleCache = async (enabled: boolean) => {
    if (isDataBusy) return;
    const next = { ...cacheConfig, enabled };
    setCacheConfig(next);
    setCacheBusy(true);
    setCacheNotice('');
    setCacheError('');
    try {
      if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
      const status = await api.setTranslationCache(next);
      setCacheStatus(status);
      setCacheNotice(status.enabled ? '已启用翻译持久缓存' : '已停用翻译持久缓存');
    } catch (caught) {
      setCacheError(errorMessage(caught));
    } finally {
      setCacheBusy(false);
    }
  };

  const handleSaveCacheConfig = async () => {
    if (isDataBusy) return;
    setCacheBusy(true);
    setCacheNotice('');
    setCacheError('');
    try {
      if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
      const status = await api.setTranslationCache(cacheConfig);
      setCacheStatus(status);
      setCacheNotice('已保存翻译缓存设置');
    } catch (caught) {
      setCacheError(errorMessage(caught));
    } finally {
      setCacheBusy(false);
    }
  };

  const handleClearCache = async () => {
    if (isDataBusy) return;
    setCacheBusy(true);
    setCacheNotice('');
    setCacheError('');
    try {
      if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
      const status = await api.clearTranslationCache();
      setCacheStatus(status);
      setCacheNotice('已清空翻译缓存');
    } catch (caught) {
      setCacheError(errorMessage(caught));
    } finally {
      setCacheBusy(false);
    }
  };

  // WebDAV 同步处理函数
  const handleTestWebdav = async () => {
    if (isDataBusy) return;
    setWebdavBusy(true);
    setWebdavNotice('');
    setWebdavError('');
    try {
      if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
      await persistWebdavConfig(webdav);
      const result = await api.testWebdav(webdav);
      if (!result.ok) throw new Error(result.message);
      setWebdavNotice(result.message);
    } catch (caught) {
      setWebdavError(errorMessage(caught));
    } finally {
      setWebdavBusy(false);
    }
  };

  const handleInspectWebdav = async () => {
    if (isDataBusy) return;
    setWebdavBusy(true);
    setWebdavNotice('');
    setWebdavError('');
    try {
      if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
      await persistWebdavConfig(webdav);
      const result = await api.inspectWebdav(webdav);
      setWebdavInspect(result);
      if (!result.ok) throw new Error(result.message);
      setWebdavNotice(result.message);
    } catch (caught) {
      setWebdavError(errorMessage(caught));
    } finally {
      setWebdavBusy(false);
    }
  };

  const handleUploadWebdav = async () => {
    if (isDataBusy) return;
    setWebdavBusy(true);
    setWebdavNotice('');
    setWebdavError('');
    try {
      if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
      await persistWebdavConfig(webdav);
      const inspectRes = await api.inspectWebdav(webdav);
      setWebdavInspect(inspectRes);
      if (!inspectRes.ok && !inspectRes.remote) {
        if (inspectRes.message.includes('404') || inspectRes.message.includes('没有可用备份')) {
          const uploadRes = await api.syncWebdav(webdav, 'upload', false);
          if (!uploadRes.ok) throw new Error(uploadRes.message);
          setWebdavInspect(null);
          setWebdavNotice(uploadRes.message);
          return;
        }
        throw new Error(inspectRes.message);
      }

      if (inspectRes.conflict === 'incompatible') {
        throw new Error('云端备份版本不兼容，无法覆盖上传。');
      }

      if (inspectRes.remote && (!inspectRes.conditionalWrite || !inspectRes.remoteEtag)) {
        throw new Error(
          inspectRes.message ||
            '云端未提供有效的强 ETag，无法安全覆盖已有备份。请使用支持强 ETag 的 WebDAV，或先下载到本地后再处理。',
        );
      }

      if (inspectRes.conflict === 'both-changed' || inspectRes.conflict === 'remote-newer') {
        setPendingUploadInspect(inspectRes);
        setConfirmWebdavUpload(true);
        setWebdavNotice('检测到冲突，请确认是否覆盖云端备份');
        return;
      }

      const uploadRes = await api.syncWebdav(
        webdav,
        'upload',
        false,
        inspectRes.remote?.manifest.createdAt,
        inspectRes.remoteEtag,
      );
      if (!uploadRes.ok) throw new Error(uploadRes.message);
      setWebdavInspect(null);
      setWebdavNotice(uploadRes.message);
    } catch (caught) {
      setWebdavError(errorMessage(caught));
    } finally {
      setWebdavBusy(false);
    }
  };

  const handleRestoreWebdav = async () => {
    if (isDataBusy) return;
    setWebdavBusy(true);
    setWebdavNotice('');
    setWebdavError('');
    try {
      if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
      await persistWebdavConfig(webdav);
      let currentInspect = webdavInspect;
      if (!currentInspect) {
        const inspected = await api.inspectWebdav(webdav);
        setWebdavInspect(inspected);
        currentInspect = inspected;
      }
      if (!currentInspect) return;
      if (!currentInspect.ok && !currentInspect.remote) {
        throw new Error(currentInspect.message);
      }
      if (currentInspect.conflict === 'incompatible') {
        throw new Error('云端备份版本不兼容，无法合并恢复。请升级应用后再试。');
      }
      setConfirmWebdavRestore(true);
      setWebdavNotice('已检查云端差异，请确认是否恢复');
    } catch (caught) {
      setWebdavError(errorMessage(caught));
    } finally {
      setWebdavBusy(false);
    }
  };

  return (
    <div id="screen-settings-data" data-screen="settings-data" className="space-y-5">
      <SectionHeader title="数据管理" description="集中管理配置备份与同步，以及生词收藏导出。" />

      {/* 任务分区导航 Tab */}
      <div
        role="tablist"
        aria-label="数据管理分区"
        className="flex rounded-xl border border-hairline bg-subtle p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeSection === 'backup'}
          onClick={() => setActiveSection('backup')}
          className={`flex-1 rounded-lg py-1.5 text-xs font-medium transition-colors ${
            activeSection === 'backup'
              ? 'bg-surface font-semibold text-ink shadow-2xs'
              : 'text-ink-secondary hover:text-ink'
          }`}
        >
          配置备份与同步
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSection === 'vocab'}
          onClick={() => setActiveSection('vocab')}
          className={`flex-1 rounded-lg py-1.5 text-xs font-medium transition-colors ${
            activeSection === 'vocab'
              ? 'bg-surface font-semibold text-ink shadow-2xs'
              : 'text-ink-secondary hover:text-ink'
          }`}
        >
          生词本导出
          {vocabItems.length > 0 ? (
            <span className="ml-1.5 rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] text-ink-secondary tabular-nums">
              {vocabItems.length}
            </span>
          ) : null}
        </button>
      </div>

      {/* =========================================================================
          分区 1: 配置备份与同步（保持挂载，用 hidden 控制可见性以延续状态）
         ========================================================================= */}
      <div
        role="tabpanel"
        aria-label="配置备份与同步"
        hidden={activeSection !== 'backup'}
        className={activeSection === 'backup' ? 'space-y-4' : 'hidden'}
      >
        {/* 本机备份 */}
        <section className="space-y-3 rounded-xl border border-hairline bg-surface p-4 shadow-2xs">
          <div>
            <h4 className="m-0 text-sm font-semibold text-ink">本机备份</h4>
            <p className="m-0 mt-0.5 text-xs text-ink-secondary">备份与恢复应用设置。</p>
          </div>

          <CompactSwitch
            isSelected={includeHistory}
            onChange={setIncludeHistory}
            isDisabled={isDataBusy}
            aria-label="同时导出历史与收藏"
          >
            同时导出历史与收藏
          </CompactSwitch>

          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="primary"
              isDisabled={isDataBusy}
              onPress={handleExportBackup}
            >
              导出备份包
            </Button>
            <Button
              size="sm"
              variant="secondary"
              isDisabled={isDataBusy}
              onPress={handleInspectBackup}
            >
              选择要恢复的备份
            </Button>
          </div>

          {/* 本地备份反馈 */}
          {backupNotice ? (
            <p role="status" className="m-0 text-xs text-emerald-700 dark:text-emerald-300">
              {backupNotice}
            </p>
          ) : null}
          {backupError ? (
            <p role="alert" className="m-0 text-xs text-danger">
              {backupError}
            </p>
          ) : null}

          {/* 备份检查与恢复确认卡片 */}
          {inspect ? (
            <div className="space-y-3 rounded-xl border border-hairline bg-surface-2 p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-ink">待恢复备份包详情</span>
                <span className="text-[11px] text-ink-muted tabular-nums">
                  创建时间：{inspect.manifest.createdAt}
                </span>
              </div>

              <div
                className="rounded-lg border border-hairline bg-surface p-2 font-mono text-[11px] text-ink-secondary break-all"
                title={inspect.path}
              >
                {inspect.path}
              </div>

              <p className="m-0 text-ink-secondary">
                包含内容：服务 {inspect.manifest.summary.providersCount} · 专家{' '}
                {inspect.manifest.summary.expertsCount} · 术语库{' '}
                {inspect.manifest.summary.glossariesCount}
                {inspect.manifest.includes.history
                  ? ` · 历史记录 ${inspect.manifest.summary.historyCount} 条`
                  : ''}
              </p>

              {inspect.missingCredentialIds.length > 0 ? (
                <p className="m-0 rounded-md bg-warning-soft p-2 text-warning">
                  恢复后需重新录入 {inspect.missingCredentialIds.length} 个服务的 API 密钥。
                </p>
              ) : null}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  size="sm"
                  variant="primary"
                  isDisabled={isDataBusy}
                  onPress={() => setConfirmRestore(true)}
                >
                  确认恢复
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  isDisabled={isDataBusy}
                  onPress={handleInspectBackup}
                >
                  重新选择文件
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  isDisabled={isDataBusy}
                  onPress={() => {
                    setInspect(null);
                    setBackupNotice('');
                    setBackupError('');
                  }}
                >
                  取消选择
                </Button>
              </div>
            </div>
          ) : null}
        </section>

        {/* WebDAV 同步 */}
        <section className="space-y-3 rounded-xl border border-hairline bg-surface p-4 shadow-2xs">
          <div>
            <h4 className="m-0 text-sm font-semibold text-ink">WebDAV 同步</h4>
            <p className="m-0 mt-0.5 text-xs text-ink-secondary">
              通过兼容 WebDAV 的云端目录在多设备间同步配置。
            </p>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <TextField
              value={webdav.url}
              onChange={(url) => setWebdav((current) => ({ ...current, url }))}
              className="gap-1.5 sm:col-span-2"
            >
              <Label className="p-0 text-xs font-medium leading-5">服务器地址</Label>
              <Input aria-label="服务器地址" placeholder="https://dav.example.com/dav/LexHalo/" />
            </TextField>
            <TextField
              value={webdav.username}
              onChange={(username) => setWebdav((current) => ({ ...current, username }))}
              className="gap-1.5"
            >
              <Label className="p-0 text-xs font-medium leading-5">账号</Label>
              <Input aria-label="账号" />
            </TextField>
            <TextField
              value={webdav.password}
              onChange={(password) => setWebdav((current) => ({ ...current, password }))}
              className="gap-1.5"
            >
              <Label className="p-0 text-xs font-medium leading-5">应用密码</Label>
              <Input aria-label="应用密码" type="password" />
            </TextField>
            <TextField
              value={webdav.remotePath}
              onChange={(remotePath) => setWebdav((current) => ({ ...current, remotePath }))}
              className="gap-1.5 sm:col-span-2"
            >
              <Label className="p-0 text-xs font-medium leading-5">远端路径</Label>
              <Input aria-label="远端路径" />
            </TextField>
          </div>

          <CompactSwitch
            isSelected={webdav.includeHistory}
            isDisabled={isDataBusy}
            onChange={(includeHistory) => setWebdav((current) => ({ ...current, includeHistory }))}
            aria-label="同步时包含历史与收藏"
          >
            同步时包含历史与收藏
          </CompactSwitch>

          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              isDisabled={isDataBusy}
              onPress={handleTestWebdav}
            >
              测试连接
            </Button>
            <Button
              size="sm"
              variant="secondary"
              isDisabled={isDataBusy}
              onPress={handleInspectWebdav}
            >
              预览云端
            </Button>
            <Button
              size="sm"
              variant="secondary"
              isDisabled={isDataBusy}
              onPress={handleUploadWebdav}
            >
              上传到云端
            </Button>
            <Button
              size="sm"
              variant="secondary"
              isDisabled={isDataBusy}
              onPress={handleRestoreWebdav}
            >
              从云端恢复
            </Button>
          </div>

          {/* WebDAV 差异预览与提示 */}
          {webdavInspect ? (
            <div className="space-y-2 rounded-xl border border-hairline bg-surface-2 p-3.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-ink">云端备份差异</span>
                <span className="rounded-full bg-subtle px-2 py-0.5 text-[10px] font-medium text-ink-secondary">
                  {conflictBadgeText(webdavInspect.conflict)}
                </span>
              </div>
              {webdavInspect.remote ? (
                <>
                  <p className="m-0 text-ink tabular-nums">
                    云端版本：{webdavInspect.remote.manifest.createdAt}
                  </p>
                  <p className="m-0 text-ink-secondary">
                    服务 {webdavInspect.remote.manifest.summary.providersCount} · 专家{' '}
                    {webdavInspect.remote.manifest.summary.expertsCount} · 术语库{' '}
                    {webdavInspect.remote.manifest.summary.glossariesCount}
                  </p>
                  <p className="m-0 text-ink-secondary">
                    {historyRestoreNotice(webdavInspect.remote)}
                  </p>
                  {webdavInspect.remote.missingCredentialIds.length > 0 ? (
                    <p className="m-0 text-warning">
                      恢复后需重新录入 {webdavInspect.remote.missingCredentialIds.length}{' '}
                      个服务的密钥。
                    </p>
                  ) : null}
                </>
              ) : (
                <p className="m-0 text-ink-secondary">云端暂无可用备份</p>
              )}
              <p
                className={`m-0 ${
                  webdavInspect.conflict === 'both-changed' ||
                  webdavInspect.conflict === 'incompatible' ||
                  (webdavInspect.remote && !webdavInspect.conditionalWrite)
                    ? 'text-warning'
                    : 'text-ink-secondary'
                }`}
              >
                {webdavInspect.message}
              </p>
            </div>
          ) : null}

          {/* WebDAV 反馈 */}
          {webdavNotice ? (
            <p role="status" className="m-0 text-xs text-emerald-700 dark:text-emerald-300">
              {webdavNotice}
            </p>
          ) : null}
          {webdavError ? (
            <p role="alert" className="m-0 text-xs text-danger">
              {webdavError}
            </p>
          ) : null}
        </section>

        {/* 翻译缓存（按需展开紧凑设置区） */}
        <details className="group rounded-xl border border-hairline bg-surface shadow-2xs">
          <summary className="flex cursor-pointer list-none items-center justify-between p-4 text-sm font-semibold text-ink select-none">
            <div className="flex items-center gap-2">
              <h4 className="m-0 text-sm font-semibold text-ink">翻译缓存</h4>
              <span className="text-xs font-normal text-ink-muted tabular-nums">
                {cacheConfig.enabled ? `已启用（${cacheStatus?.entries ?? 0} 条）` : '未启用'}
              </span>
            </div>
            <ChevronDown
              size={15}
              className="shrink-0 text-ink-muted transition-transform group-open:rotate-180"
            />
          </summary>

          <div className="space-y-3 border-t border-hairline p-4 pt-3">
            <p className="m-0 text-xs text-ink-secondary">命中缓存时使用已保存的译文。默认关闭。</p>

            <CompactSwitch
              isSelected={cacheConfig.enabled}
              isDisabled={isDataBusy}
              onChange={handleToggleCache}
              aria-label="启用翻译缓存"
            >
              启用翻译缓存
            </CompactSwitch>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <TextField
                value={String(cacheConfig.maxEntries)}
                onChange={(val) => {
                  const num = parseInt(val, 10);
                  setCacheConfig((prev) => ({ ...prev, maxEntries: isNaN(num) ? 0 : num }));
                }}
                isDisabled={isDataBusy || !cacheConfig.enabled}
                className="gap-1.5"
              >
                <Label className="p-0 text-xs font-medium leading-5">容量上限（条）</Label>
                <Input aria-label="容量上限" type="number" min="1" max="10000" />
              </TextField>
              <TextField
                value={String(cacheConfig.ttlHours)}
                onChange={(val) => {
                  const num = parseInt(val, 10);
                  setCacheConfig((prev) => ({ ...prev, ttlHours: isNaN(num) ? 0 : num }));
                }}
                isDisabled={isDataBusy || !cacheConfig.enabled}
                className="gap-1.5"
              >
                <Label className="p-0 text-xs font-medium leading-5">有效期（小时）</Label>
                <Input aria-label="有效期" type="number" min="1" max="8760" />
              </TextField>
            </div>

            {cacheStatus ? (
              <p className="m-0 text-xs text-ink-muted tabular-nums">
                当前缓存：{cacheStatus.entries} 条
                {cacheStatus.fileSizeBytes > 0
                  ? `（${(cacheStatus.fileSizeBytes / 1024).toFixed(1)} KB）`
                  : ''}
              </p>
            ) : null}

            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="secondary"
                isDisabled={isDataBusy || !cacheConfig.enabled}
                onPress={handleSaveCacheConfig}
              >
                保存缓存设置
              </Button>
              <Button
                size="sm"
                variant="secondary"
                isDisabled={isDataBusy}
                onPress={handleClearCache}
              >
                清空缓存
              </Button>
            </div>

            {/* 缓存反馈 */}
            {cacheNotice ? (
              <p role="status" className="m-0 text-xs text-emerald-700 dark:text-emerald-300">
                {cacheNotice}
              </p>
            ) : null}
            {cacheError ? (
              <p role="alert" className="m-0 text-xs text-danger">
                {cacheError}
              </p>
            ) : null}
          </div>
        </details>
      </div>

      {/* =========================================================================
          分区 2: 生词本导出（保持挂载，用 hidden 控制可见性以延续表单状态）
         ========================================================================= */}
      <div
        role="tabpanel"
        aria-label="生词本导出"
        hidden={activeSection !== 'vocab'}
        className={
          activeSection === 'vocab'
            ? 'rounded-xl border border-hairline bg-surface p-4 shadow-2xs'
            : 'hidden'
        }
      >
        <VocabExportPanel items={vocabItems} />
      </div>

      {/* 确认弹窗 */}
      <ConfirmDialog
        isOpen={confirmRestore}
        title="恢复备份"
        description={
          <>
            <p>将用备份替换本机的服务、专家、术语和偏好。</p>
            <p>{historyRestoreNotice(inspect)}</p>
            <p>备份中的服务密钥会一并恢复。是否继续？</p>
          </>
        }
        confirmLabel="恢复"
        cancelLabel="取消"
        onCancel={() => setConfirmRestore(false)}
        onConfirm={handleConfirmRestore}
      />

      <ConfirmDialog
        isOpen={confirmWebdavRestore}
        title="从云端恢复备份"
        description={
          <>
            <p>
              {webdavInspect?.conflict === 'both-changed' ? '检测到本机与云端均有修改。' : ''}
              将用云端备份替换本机的服务、专家、术语和偏好。
            </p>
            <p>{historyRestoreNotice(webdavInspect?.remote)}</p>
            <p>备份中的服务密钥会一并恢复。是否确认覆盖？</p>
          </>
        }
        confirmLabel="确认覆盖恢复"
        cancelLabel="取消"
        onCancel={() => setConfirmWebdavRestore(false)}
        onConfirm={async () => {
          if (isDataBusy) return;
          setConfirmWebdavRestore(false);
          setWebdavBusy(true);
          setWebdavNotice('');
          setWebdavError('');
          try {
            if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
            await persistWebdavConfig(webdav);
            const result = await api.syncWebdav(webdav, 'download');
            if (!result.ok) throw new Error(result.message);
            setWebdavInspect(null);
            setWebdavNotice(result.message);
          } catch (caught) {
            setWebdavError(errorMessage(caught));
          } finally {
            setWebdavBusy(false);
          }
        }}
      />

      <ConfirmDialog
        isOpen={confirmWebdavUpload}
        title="覆盖云端备份"
        description={
          pendingUploadInspect?.conflict === 'both-changed'
            ? '检测到双端均有修改。上传本地配置将覆盖云端现有备份，且无法撤销。是否确认覆盖？'
            : '检测到云端备份较新。上传本地配置将覆盖较新的云端备份。是否确认覆盖？'
        }
        confirmLabel="确认覆盖上传"
        cancelLabel="取消"
        onCancel={() => {
          setConfirmWebdavUpload(false);
          setPendingUploadInspect(null);
        }}
        onConfirm={async () => {
          if (isDataBusy) return;
          const targetInspect = pendingUploadInspect;
          setConfirmWebdavUpload(false);
          setPendingUploadInspect(null);
          setWebdavBusy(true);
          setWebdavNotice('');
          setWebdavError('');
          try {
            if (!isDesktopProduct()) throw new Error(desktopOnlyMessage());
            await persistWebdavConfig(webdav);
            if (
              targetInspect?.remote &&
              (!targetInspect.conditionalWrite || !targetInspect.remoteEtag)
            ) {
              throw new Error(
                targetInspect.message ||
                  '云端未提供有效的强 ETag，无法安全覆盖已有备份。请使用支持强 ETag 的 WebDAV，或先下载到本地后再处理。',
              );
            }
            const result = await api.syncWebdav(
              webdav,
              'upload',
              true,
              targetInspect?.remote?.manifest.createdAt,
              targetInspect?.remoteEtag,
            );
            if (!result.ok) throw new Error(result.message);
            setWebdavInspect(null);
            setWebdavNotice(result.message);
          } catch (caught) {
            setWebdavError(errorMessage(caught));
          } finally {
            setWebdavBusy(false);
          }
        }}
      />
    </div>
  );
}
