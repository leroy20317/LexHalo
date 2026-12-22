import { useState } from 'react';
import { Button, CompactSelect, CompactSwitch, Input, Label, TextField } from '../../components/ui';
import { isDesktopProduct } from '../../desktop/productShell';
import { api, errorMessage } from '../../services/client';
import type {
  AnkiExportConfig,
  EudicExportConfig,
  VocabExportReport,
  VocabItem,
  VocabTarget,
} from '../../types/vocab';

export interface VocabExportPanelProps {
  items: VocabItem[];
  exportAnki?: (config: AnkiExportConfig, items: VocabItem[]) => Promise<VocabExportReport>;
  exportEudic?: (config: EudicExportConfig, items: VocabItem[]) => Promise<VocabExportReport>;
}

const DEFAULT_ANKI: AnkiExportConfig = {
  endpoint: 'http://127.0.0.1:8765',
  deckName: 'LexHalo',
  modelName: 'Basic',
  frontField: 'Front',
  backField: 'Back',
  allowDuplicate: false,
};

export function VocabExportPanel({ items, exportAnki, exportEudic }: VocabExportPanelProps) {
  const [target, setTarget] = useState<VocabTarget>('anki');
  const [anki, setAnki] = useState(DEFAULT_ANKI);
  const [eudic, setEudic] = useState<EudicExportConfig>({ token: '', bookId: '0' });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const run = async () => {
    setBusy(true);
    setNotice('');
    setError('');
    try {
      if (items.length === 0) throw new Error('请先收藏要导出的词条');
      if (target === 'anki') {
        const send =
          exportAnki ??
          ((config: AnkiExportConfig, rows: VocabItem[]) => {
            if (!isDesktopProduct()) throw new Error('请先启动 Anki 并安装 AnkiConnect');
            return api.exportVocabAnki(config, rows);
          });
        const report = await send(anki, items);
        setNotice(report.message);
      } else {
        if (!eudic.token.trim()) throw new Error('请填写欧路 Token');
        const send =
          exportEudic ??
          ((config: EudicExportConfig, rows: VocabItem[]) => {
            if (!isDesktopProduct()) throw new Error('请在桌面应用中导出到欧路');
            return api.exportVocabEudic(config, rows);
          });
        const report = await send(eudic, items);
        setNotice(report.message);
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-4" data-testid="vocab-export-panel">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="m-0 text-sm font-semibold text-ink">导出收藏</h4>
          <span className="rounded-full bg-subtle px-2.5 py-0.5 text-xs font-medium text-ink-secondary tabular-nums">
            待导出词条：{items.length} 条
          </span>
        </div>
        <p className="m-0 mt-0.5 text-xs text-ink-secondary">
          把已收藏的词条送到 Anki 或欧路词典。导出失败不会修改本地收藏记录。
        </p>
      </div>

      {items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-hairline-strong bg-surface-2 p-4 text-center text-xs text-ink-muted">
          暂无收藏词条。可在翻译浮窗或历史记录中点击星标收藏，随后在此批量导出。
        </div>
      ) : null}

      <CompactSelect
        label="导出目标"
        aria-label="导出目标"
        selectedKey={target}
        onSelectionChange={(key) => setTarget(key as VocabTarget)}
        items={[
          { id: 'anki', label: 'AnkiConnect' },
          { id: 'eudic', label: '欧路词典' },
        ]}
      />

      {target === 'anki' ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <TextField
            value={anki.endpoint}
            onChange={(endpoint) => setAnki({ ...anki, endpoint })}
            className="gap-1.5 sm:col-span-2"
          >
            <Label className="p-0 text-xs font-medium leading-5">AnkiConnect 地址</Label>
            <Input aria-label="AnkiConnect 地址" />
          </TextField>
          <TextField
            value={anki.deckName}
            onChange={(deckName) => setAnki({ ...anki, deckName })}
            className="gap-1.5"
          >
            <Label className="p-0 text-xs font-medium leading-5">牌组</Label>
            <Input aria-label="牌组" />
          </TextField>
          <TextField
            value={anki.modelName}
            onChange={(modelName) => setAnki({ ...anki, modelName })}
            className="gap-1.5"
          >
            <Label className="p-0 text-xs font-medium leading-5">笔记模板</Label>
            <Input aria-label="笔记模板" />
          </TextField>
          <TextField
            value={anki.frontField}
            onChange={(frontField) => setAnki({ ...anki, frontField })}
            className="gap-1.5"
          >
            <Label className="p-0 text-xs font-medium leading-5">正面字段</Label>
            <Input aria-label="正面字段" />
          </TextField>
          <TextField
            value={anki.backField}
            onChange={(backField) => setAnki({ ...anki, backField })}
            className="gap-1.5"
          >
            <Label className="p-0 text-xs font-medium leading-5">背面字段</Label>
            <Input aria-label="背面字段" />
          </TextField>
          <div className="sm:col-span-2">
            <CompactSwitch
              isSelected={anki.allowDuplicate}
              onChange={(allowDuplicate) => setAnki({ ...anki, allowDuplicate })}
              aria-label="允许重复卡片"
            >
              允许重复卡片
            </CompactSwitch>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <TextField
            type="password"
            value={eudic.token}
            onChange={(token) => setEudic({ ...eudic, token })}
            className="gap-1.5"
          >
            <Label className="p-0 text-xs font-medium leading-5">欧路 Token</Label>
            <Input aria-label="欧路 Token" />
          </TextField>
          <TextField
            value={eudic.bookId}
            onChange={(bookId) => setEudic({ ...eudic, bookId })}
            className="gap-1.5"
          >
            <Label className="p-0 text-xs font-medium leading-5">词本</Label>
            <Input aria-label="欧路词本" />
          </TextField>
        </div>
      )}

      <div className="flex items-center gap-3">
        <Button
          size="sm"
          variant="primary"
          isDisabled={busy || items.length === 0}
          onPress={() => void run()}
        >
          导出收藏
        </Button>
      </div>

      {notice ? (
        <p role="status" className="m-0 text-xs text-emerald-700 dark:text-emerald-400">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="m-0 text-xs text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}
