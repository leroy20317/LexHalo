/**
 * Local HeroUI v3 surface.
 *
 * Exports shared HeroUI components and local UI components.
 *
 * Installed API (@heroui/react 3.2.6): Select compound + ListBox.Item + TextArea.
 * There is no SelectItem / Textarea export.
 */
export {
  AlertDialog,
  Button,
  Description,
  FieldError,
  Input,
  Label,
  ListBox,
  Modal,
  Radio,
  RadioGroup,
  Select,
  Switch,
  TextArea,
  TextField,
  Tooltip,
} from '@heroui/react';

export {
  CompactSelect,
  type CompactSelectDensity,
  type CompactSelectItem,
  type CompactSelectProps,
} from './CompactSelect';
export { CompactSwitch, type CompactSwitchProps } from './CompactSwitch';
export { ConfirmDialog, type ConfirmDialogProps } from './ConfirmDialog';
export {
  AppScrollArea,
  type AppScrollAreaProps,
  type ScrollShadowVisibility,
} from './AppScrollArea';
export {
  AppToastRegion,
  createToastQueue,
  publishTransientToast,
  dismissTransientToasts,
  transientStatusFor,
  type TransientStatus,
} from './appToast';
export {
  WINDOW_OVERLAY_BACKDROP_CLASS,
  WINDOW_OVERLAY_CONTAINER_CLASS,
  WINDOW_OVERLAY_HOST_CLASS,
  isOverlayPortalReady,
} from './windowOverlay';
export {
  FieldRow,
  SectionCard,
  SectionHeader,
  type FieldRowProps,
  type SectionCardProps,
  type SectionHeaderProps,
} from './SectionCard';
export { RankBadge, type RankBadgeProps } from './RankBadge';
export { StatusBadge, type StatusBadgeProps, type StatusBadgeTone } from './StatusBadge';
export {
  SegmentedControl,
  type SegmentedControlProps,
  type SegmentedItem,
} from './SegmentedControl';
export { ServiceOrderPreviewBar, type ServiceOrderPreviewBarProps } from './ServiceOrderPreviewBar';
export {
  SettingsShell,
  type SettingsShellNavGroup,
  type SettingsShellNavItem,
  type SettingsShellProps,
} from './SettingsShell';
