import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@heroui/react';

export interface SettingsShellNavItem {
  id: string;
  label: string;
  icon: LucideIcon;
  badge?: string;
  isActive: boolean;
  onSelect: () => void;
}

export interface SettingsShellNavGroup {
  id: string;
  title: string;
  items: SettingsShellNavItem[];
}

export interface SettingsShellProps {
  brandIconUrl?: string;
  brandTitle?: string;
  brandSubtitle?: string;
  groups: SettingsShellNavGroup[];
  footerNote?: ReactNode;
  children: ReactNode;
}

export function SettingsShell({
  brandIconUrl,
  brandTitle = 'LexHalo',
  brandSubtitle = '控制中心',
  groups,
  footerNote,
  children,
}: SettingsShellProps) {
  return (
    <div className="atelier-shell-body">
      <nav aria-label="设置导航" className="atelier-rail p-3 text-xs select-none">
        <div className="space-y-4">
          <div className="flex items-center gap-2.5 px-2 pt-0.5">
            {brandIconUrl ? (
              <img src={brandIconUrl} alt="" className="size-7 shrink-0 rounded-lg" />
            ) : null}
            <div className="min-w-0">
              <div className="truncate text-[13px] font-bold text-ink">{brandTitle}</div>
              <div className="truncate text-[11px] text-ink-muted">{brandSubtitle}</div>
            </div>
          </div>

          <div className="atelier-rail-groups space-y-3.5">
            {groups.map((group) => (
              <div key={group.id} className="space-y-1">
                <div className="atelier-rail-group-title px-2.5 pb-0.5 text-[10px] font-semibold tracking-wider text-ink-muted uppercase">
                  {group.title}
                </div>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <Button
                      key={item.id}
                      data-settings-nav-item=""
                      variant="ghost"
                      size="sm"
                      fullWidth
                      onPress={item.onSelect}
                      aria-current={item.isActive ? 'page' : undefined}
                      className={`flex h-8 min-h-8 items-center !justify-start gap-2 rounded-lg px-2.5 text-left text-xs font-medium whitespace-nowrap transition-colors max-[779px]:w-auto ${
                        item.isActive
                          ? 'bg-accent text-accent-fg shadow-2xs hover:bg-accent-hover'
                          : 'text-ink-secondary hover:bg-subtle hover:text-ink'
                      }`}
                    >
                      <Icon size={14} className="shrink-0" />
                      <span className="truncate">{item.label}</span>
                      {item.badge ? (
                        <span
                          className={`ml-auto shrink-0 rounded-full px-1.5 py-0.5 text-[10px] leading-none font-semibold ${
                            item.isActive
                              ? 'bg-white/20 text-accent-fg'
                              : 'bg-accent/12 text-accent-ink'
                          }`}
                        >
                          {item.badge}
                        </span>
                      ) : null}
                    </Button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>

        {footerNote ? (
          <div className="atelier-rail-footer mt-4 border-t border-hairline px-2 pt-3 text-[11px] text-ink-muted">
            {footerNote}
          </div>
        ) : null}
      </nav>

      {children}
    </div>
  );
}
