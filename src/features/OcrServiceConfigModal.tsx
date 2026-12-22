import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Eye,
  EyeOff,
  Globe,
  HardDrive,
  RotateCw,
  Sparkles,
  X,
} from 'lucide-react';
import type { LocalNativeOcrConfig, OcrConfig, TencentCloudOcrConfig } from '../types/ui';

interface OcrServiceConfigModalProps {
  isOpen: boolean;
  config: OcrConfig | null;
  onClose: () => void;
  onSave: (updated: OcrConfig) => void;
}

export function OcrServiceConfigModal({
  isOpen,
  config,
  onClose,
  onSave,
}: OcrServiceConfigModalProps) {
  if (!isOpen || !config) return null;

  return (
    <OcrServiceConfigFormInner key={config.id} config={config} onClose={onClose} onSave={onSave} />
  );
}

function OcrServiceConfigFormInner({
  config,
  onClose,
  onSave,
}: {
  config: OcrConfig;
  onClose: () => void;
  onSave: (updated: OcrConfig) => void;
}) {
  const [formConfig, setFormConfig] = useState<OcrConfig>({ ...config });
  const [isDirty, setIsDirty] = useState(false);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  const [showSecretKey, setShowSecretKey] = useState(false);

  // 连通性测试模拟
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle');
  const [testResultMsg, setTestResultMsg] = useState('');

  const modalRef = useRef<HTMLDivElement>(null);
  const discardDialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusedElement = useRef<HTMLElement | null>(null);

  // 记忆打开前焦点并在关闭时还原
  useEffect(() => {
    previousFocusedElement.current = document.activeElement as HTMLElement | null;
    return () => {
      previousFocusedElement.current?.focus();
    };
  }, []);

  // 聚焦首个输入控件
  useEffect(() => {
    const timer = setTimeout(() => {
      const firstInput = modalRef.current?.querySelector<HTMLInputElement>(
        'input:not([disabled]), select:not([disabled])',
      );
      firstInput?.focus();
    }, 50);
    return () => clearTimeout(timer);
  }, []);

  // 聚焦放弃修改弹窗首个按钮
  useEffect(() => {
    if (showDiscardConfirm) {
      const timer = setTimeout(() => {
        const firstBtn = discardDialogRef.current?.querySelector<HTMLButtonElement>('button');
        firstBtn?.focus();
      }, 40);
      return () => clearTimeout(timer);
    }
  }, [showDiscardConfirm]);

  // 校验有效性 (D03-F14: 超时时间严格限定在 1000ms ~ 30000ms)
  const isFormValid = (): boolean => {
    if (!formConfig.name.trim()) return false;
    if (formConfig.type === 'tencent-cloud') {
      const tc = formConfig as TencentCloudOcrConfig;
      if (!tc.secretId.trim() || !tc.secretKey.trim()) return false;
      if (!tc.region) return false;
      if (Number.isNaN(tc.timeoutMs) || tc.timeoutMs < 1000 || tc.timeoutMs > 30000) return false;
    }
    return true;
  };

  const handleFieldChange = (partial: Partial<OcrConfig>) => {
    setFormConfig((prev) => ({ ...prev, ...partial }) as OcrConfig);
    setIsDirty(true);
    setTestStatus('idle');
  };

  const handleTencentFieldChange = (partial: Partial<TencentCloudOcrConfig>) => {
    setFormConfig((prev) => ({ ...prev, ...partial }) as TencentCloudOcrConfig);
    setIsDirty(true);
    setTestStatus('idle');
  };

  const handleTestConnection = () => {
    setTestStatus('testing');
    setTimeout(() => {
      if (formConfig.type === 'tencent-cloud') {
        const tc = formConfig as TencentCloudOcrConfig;
        if (!tc.secretId.trim() || !tc.secretKey.trim()) {
          setTestStatus('error');
          setTestResultMsg('SecretId 或 SecretKey 为空，模拟测试失败');
          return;
        }
        setTestStatus('success');
        setTestResultMsg(`腾讯云 API 响应正常 · 地域 ${tc.region} · 延时 168ms`);
      } else {
        setTestStatus('success');
        setTestResultMsg('系统原生离线 OCR 引擎就绪 · 无需网络请求');
      }
    }, 600);
  };

  const handleRequestClose = useCallback(() => {
    if (isDirty) {
      setShowDiscardConfirm(true);
    } else {
      onClose();
    }
  }, [isDirty, onClose]);

  const handleConfirmDiscard = () => {
    setShowDiscardConfirm(false);
    onClose();
  };

  const handleSaveAndClose = () => {
    if (!isFormValid()) return;
    onSave(formConfig);
    onClose();
  };

  // 键盘 Focus Trap 与 Esc 处理
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (showDiscardConfirm) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setShowDiscardConfirm(false);
          return;
        }
        if (e.key === 'Tab') {
          if (!discardDialogRef.current) return;
          const focusables =
            discardDialogRef.current.querySelectorAll<HTMLElement>('button:not([disabled])');
          if (focusables.length === 0) return;
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last?.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first?.focus();
          }
        }
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        handleRequestClose();
        return;
      }

      if (e.key === 'Tab') {
        if (!modalRef.current) return;
        const focusables = modalRef.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex="0"]',
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleRequestClose, showDiscardConfirm]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      data-testid="ocr-service-config-modal-overlay"
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ocr-modal-title"
        className="relative flex max-h-[90vh] w-full max-w-[560px] flex-col overflow-hidden rounded-2xl border border-hairline-strong bg-surface shadow-2xl transition-all dark:bg-[#101927]"
      >
        {/* Modal 顶栏 */}
        <div className="flex h-14 shrink-0 items-center justify-between border-b border-hairline px-6">
          <div className="flex items-center gap-2.5">
            <span className="flex size-9 items-center justify-center rounded-xl bg-accent-soft text-accent-ink dark:bg-accent-soft -ink">
              {formConfig.type === 'local-native' ? <HardDrive size={18} /> : <Globe size={18} />}
            </span>
            <div>
              <h2 id="ocr-modal-title" className="text-base font-bold text-ink">
                {formConfig.id.startsWith('new-') ? '添加 OCR 识别服务' : '配置 OCR 识别服务'}
              </h2>
              <p className="text-xs text-ink-muted">
                {formConfig.type === 'local-native'
                  ? '设备端原生离线引擎 · 图像不离机'
                  : '腾讯云官方 OCR 接口 (云端需显式授权)'}
              </p>
            </div>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={handleRequestClose}
            className="rounded-lg p-1.5 text-ink-muted hover:bg-subtle hover:text-ink"
            aria-label="关闭配置弹窗"
          >
            <X size={18} />
          </button>
        </div>

        {/* 表单内容滚动区 */}
        <div className="flex-1 overflow-y-auto p-6 space-y-4 text-sm text-ink">
          {/* 实例名称 */}
          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-ink-secondary">
              实例名称 <span className="text-rose-600">*</span>
            </label>
            <input
              type="text"
              aria-label="实例名称"
              value={formConfig.name}
              onChange={(e) => handleFieldChange({ name: e.target.value })}
              placeholder="例如：腾讯云 OCR (高精度版)"
              className="w-full rounded-xl border border-hairline-strong bg-surface px-3.5 py-2 text-sm text-ink outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
            />
          </div>

          {/* 腾讯云特定配置 */}
          {formConfig.type === 'tencent-cloud' && (
            <>
              {/* 接口类型选择 */}
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-ink-secondary">
                  接口类型 (API Action)
                </label>
                <select
                  value={(formConfig as TencentCloudOcrConfig).apiType}
                  onChange={(e) =>
                    handleTencentFieldChange({
                      apiType: e.target.value as 'general-accurate' | 'general-basic',
                    })
                  }
                  className="w-full rounded-xl border border-hairline-strong bg-surface px-3.5 py-2 text-sm text-ink outline-none focus:border-accent"
                >
                  <option value="general-accurate">
                    通用文字识别（高精度版）- GeneralAccurateOCR（推荐）
                  </option>
                  <option value="general-basic">通用印刷体识别 - GeneralBasicOCR（快速）</option>
                </select>
                <p className="text-[11px] text-ink-muted">
                  依据腾讯云官方 2026-10-16
                  文档，高精度版在多语言、不规则字体与复杂背景下识别率更高。
                </p>
              </div>

              {/* SecretId */}
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-ink-secondary">
                  SecretId <span className="text-rose-600">*</span>
                </label>
                <input
                  type="text"
                  aria-label="SecretId"
                  value={(formConfig as TencentCloudOcrConfig).secretId}
                  onChange={(e) => handleTencentFieldChange({ secretId: e.target.value })}
                  placeholder="AKIDxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                  className="w-full font-mono rounded-xl border border-hairline-strong bg-surface px-3.5 py-2 text-xs text-ink outline-none focus:border-accent"
                />
              </div>

              {/* SecretKey */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="block text-xs font-semibold text-ink-secondary">
                    SecretKey <span className="text-rose-600">*</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowSecretKey(!showSecretKey)}
                    className="flex items-center gap-1 text-[11px] text-accent hover:text-accent"
                  >
                    {showSecretKey ? <EyeOff size={12} /> : <Eye size={12} />}
                    {showSecretKey ? '隐藏' : '显示'}
                  </button>
                </div>
                <input
                  type={showSecretKey ? 'text' : 'password'}
                  aria-label="SecretKey"
                  value={(formConfig as TencentCloudOcrConfig).secretKey}
                  onChange={(e) => handleTencentFieldChange({ secretKey: e.target.value })}
                  placeholder="••••••••••••••••••••••••••••••••"
                  className="w-full font-mono rounded-xl border border-hairline-strong bg-surface px-3.5 py-2 text-xs text-ink outline-none focus:border-accent"
                />
              </div>

              {/* 服务地域 Region 与 超时 */}
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold text-ink-secondary">
                    服务地域 (Region)
                  </label>
                  <select
                    value={(formConfig as TencentCloudOcrConfig).region}
                    onChange={(e) => handleTencentFieldChange({ region: e.target.value })}
                    className="w-full rounded-xl border border-hairline-strong bg-surface px-3 py-2 text-xs text-ink outline-none focus:border-accent"
                  >
                    <option value="ap-guangzhou">华南地区 (广州)</option>
                    <option value="ap-shanghai">华东地区 (上海)</option>
                    <option value="ap-beijing">华北地区 (北京)</option>
                    <option value="ap-hongkong">港澳台 (中国香港)</option>
                    <option value="ap-singapore">亚太东南 (新加坡)</option>
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label className="block text-xs font-semibold text-ink-secondary">
                    请求超时 (1000ms ~ 30000ms)
                  </label>
                  <input
                    type="number"
                    aria-label="请求超时 (1000ms ~ 30000ms)"
                    min={1000}
                    max={30000}
                    step={1000}
                    value={(formConfig as TencentCloudOcrConfig).timeoutMs}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10);
                      handleTencentFieldChange({
                        timeoutMs: Number.isNaN(val) ? 0 : val,
                      });
                    }}
                    className={`w-full rounded-xl border bg-surface px-3 py-2 text-xs text-ink outline-none ${
                      (formConfig as TencentCloudOcrConfig).timeoutMs < 1000 ||
                      (formConfig as TencentCloudOcrConfig).timeoutMs > 30000
                        ? 'border-rose-500 focus:border-rose-600'
                        : 'border-hairline-strong focus:border-accent '
                    }`}
                  />
                  {((formConfig as TencentCloudOcrConfig).timeoutMs < 1000 ||
                    (formConfig as TencentCloudOcrConfig).timeoutMs > 30000) && (
                    <p className="text-[11px] text-rose-600">超时时间需在 1000ms ~ 30000ms 之间</p>
                  )}
                </div>
              </div>

              {/* 官方端点展示 (只读说明) */}
              <div className="rounded-xl border border-hairline bg-surface-2 p-3 text-xs text-ink-secondary space-y-1">
                <div className="flex items-center gap-1.5 font-semibold text-ink-secondary">
                  <Globe size={13} className="text-accent" />
                  <span>官方服务域名：ocr.tencentcloudapi.com</span>
                </div>
                <p className="text-[11px] text-ink-muted">
                  按官方规范直连腾讯云 API 网关，不设任意自定义 Endpoint 破坏凭据安全性。
                </p>
              </div>

              {/* 隐私边界明示 */}
              <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                <div className="flex items-center gap-1.5 font-semibold mb-0.5">
                  <AlertTriangle size={13} className="shrink-0 text-amber-700" />
                  <span>云端数据传输隐私说明</span>
                </div>
                <p className="text-[11px] leading-relaxed">
                  保存此配置不代表自动开启云端识别。每次截图识别仍默认采用离线本地引擎，仅在您显式调整并二次确认后，当前局部切片图片才会通过
                  HTTPS 发往所选腾讯云端点。
                </p>
              </div>
            </>
          )}

          {/* 系统原生离线 OCR 说明 */}
          {formConfig.type === 'local-native' && (
            <div className="rounded-xl border border-hairline bg-surface-2 p-4 text-xs text-ink-secondary space-y-2">
              <div className="flex items-center gap-2 font-semibold">
                <Check size={16} className="text-emerald-600" />
                <span>系统原生离线能力已就绪</span>
              </div>
              <p className="text-xs leading-relaxed text-ink-secondary">
                当前平台内置引擎为{' '}
                <span className="font-mono font-medium text-ink">
                  {(formConfig as LocalNativeOcrConfig).engineName}
                </span>
                ，无需配置 API 密钥，识别过程在本机离线运行。
              </p>
              <div className="pt-1">
                <span className="block text-[11px] font-semibold text-ink-muted mb-1">
                  已安装识别语言包：
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {(formConfig as LocalNativeOcrConfig).installedLanguages.map((lang) => (
                    <span
                      key={lang}
                      className="rounded bg-subtle px-2 py-0.5 font-mono text-[10px] text-ink-secondary"
                    >
                      {lang}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* 连通性测试状态展示 */}
          {testStatus !== 'idle' && (
            <div
              className={`flex items-center gap-2 rounded-xl p-3 text-xs ${
                testStatus === 'testing'
                  ? 'bg-subtle text-ink-secondary '
                  : testStatus === 'success'
                    ? 'border border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-200'
                    : 'border border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-800 dark:bg-rose-950/70 dark:text-rose-200'
              }`}
            >
              {testStatus === 'testing' && (
                <RotateCw size={14} className="animate-spin text-accent" />
              )}
              {testStatus === 'success' && <Check size={14} className="text-emerald-600" />}
              {testStatus === 'error' && <AlertCircle size={14} className="text-rose-600" />}
              <span>
                {testStatus === 'testing' ? '正在模拟向 API 发送探测请求…' : testResultMsg}
              </span>
            </div>
          )}
        </div>

        {/* Modal 底栏操作 */}
        <div className="flex h-16 shrink-0 items-center justify-between border-t border-hairline bg-surface-2 px-6">
          <div>
            {formConfig.type === 'tencent-cloud' && (
              <button
                type="button"
                onClick={handleTestConnection}
                disabled={testStatus === 'testing'}
                className="flex items-center gap-1.5 rounded-xl border border-hairline-strong bg-surface px-3 py-1.5 text-xs font-semibold text-ink-secondary hover:bg-subtle disabled:opacity-50"
              >
                <Sparkles size={13} className="text-accent" />
                <span>模拟测试连通性</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleRequestClose}
              className="rounded-xl border border-hairline-strong bg-surface px-4 py-2 text-xs font-semibold text-ink-secondary hover:bg-subtle"
            >
              取消
            </button>
            <button
              type="button"
              onClick={handleSaveAndClose}
              disabled={!isFormValid()}
              className="rounded-xl bg-accent px-5 py-2 text-xs font-semibold text-accent-fg shadow-xs hover:bg-accent-hover disabled:opacity-40"
            >
              保存实例
            </button>
          </div>
        </div>

        {/* 二次确认放弃修改弹窗 */}
        {showDiscardConfirm && (
          <div
            className="absolute inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
            data-testid="discard-confirm-overlay"
          >
            <div
              ref={discardDialogRef}
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="discard-title"
              aria-describedby="discard-desc"
              className="w-full max-w-[400px] rounded-2xl border border-hairline bg-surface p-5 shadow-2xl"
            >
              <div className="flex items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                  <AlertTriangle size={18} />
                </span>
                <div className="space-y-1">
                  <h3 id="discard-title" className="text-sm font-bold text-ink">
                    放弃未保存的 OCR 配置修改？
                  </h3>
                  <p id="discard-desc" className="text-xs text-ink-secondary">
                    当前表单已有编辑内容，离开后所填写的凭据与修改将丢失。
                  </p>
                </div>
              </div>
              <div className="mt-5 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowDiscardConfirm(false)}
                  className="rounded-xl border border-hairline-strong bg-surface px-3 py-1.5 text-xs font-semibold text-ink-secondary hover:bg-subtle"
                >
                  继续编辑
                </button>
                <button
                  type="button"
                  onClick={handleConfirmDiscard}
                  className="rounded-xl bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
                >
                  放弃并离开
                </button>
                <button
                  type="button"
                  onClick={handleSaveAndClose}
                  disabled={!isFormValid()}
                  className="rounded-xl bg-accent px-3.5 py-1.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-40"
                >
                  保存并关闭
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
