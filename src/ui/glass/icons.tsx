import type { SVGProps } from 'react';

export const GLASS_ICON_NAMES = ['nib', 'grid4', 'tray', 'clock', 'star', 'trash', 'folder', 'search', 'plus', 'import', 'chevronLeft', 'chevronRight', 'sidebar', 'undo', 'redo', 'layers', 'layout', 'layoutSingle', 'layoutT3', 'layoutCols3', 'layoutGrid', 'history', 'download', 'settings', 'sun', 'moon', 'expand', 'minimize', 'doc', 'pen', 'note', 'lasso', 'popout', 'margin', 'clip', 'link', 'eye', 'eyeOff', 'close', 'check', 'sliders', 'dial', 'cloud', 'bolt', 'cpu', 'scan', 'info', 'pouch', 'orb', 'capsule', 'hand', 'math', 'reset', 'palette', 'splitH', 'splitV', 'importPage', 'user', 'globe', 'keyboard', 'list', 'magnet'] as const;
export type GlassIconName = (typeof GLASS_ICON_NAMES)[number];
const paths: Record<GlassIconName, string> = {
  nib: '<path d="M10 2.5L15.8 11.4L12.1 13.7L10 17.5L7.9 13.7L4.2 11.4L10 2.5Z"/><circle cx="10" cy="10.2" r="1.4" fill="currentColor" stroke="none"/>',
  grid4: '<rect x="3" y="3" width="5.6" height="5.6" rx="1.4"/><rect x="11.4" y="3" width="5.6" height="5.6" rx="1.4"/><rect x="3" y="11.4" width="5.6" height="5.6" rx="1.4"/><rect x="11.4" y="11.4" width="5.6" height="5.6" rx="1.4"/>',
  tray: '<path d="M3.5 11.5L5.2 4.8A1.5 1.5 0 0 1 6.7 3.7h6.6a1.5 1.5 0 0 1 1.5 1.1l1.7 6.7"/><path d="M3.5 11.5h4.1l1 2h2.8l1-2h4.1v3.3a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5v-3.3Z"/>',
  clock: '<circle cx="10" cy="10" r="7"/><path d="M10 6.2V10l2.6 1.6"/>',
  star: '<path d="M10 3.1l2.1 4.2 4.6.7-3.3 3.2.8 4.6L10 13.6 5.8 15.8l.8-4.6L3.3 8l4.6-.7L10 3.1Z"/>',
  trash: '<path d="M4.2 6h11.6"/><path d="M8 6V4.4A1.2 1.2 0 0 1 9.2 3.2h1.6A1.2 1.2 0 0 1 12 4.4V6"/><path d="M5.6 6l.8 9.6a1.5 1.5 0 0 0 1.5 1.4h4.2a1.5 1.5 0 0 0 1.5-1.4L14.4 6"/>',
  folder: '<path d="M3 6.2A1.7 1.7 0 0 1 4.7 4.5h3.2l1.6 1.7h5.8A1.7 1.7 0 0 1 17 7.9v6.4A1.7 1.7 0 0 1 15.3 16H4.7A1.7 1.7 0 0 1 3 14.3V6.2Z"/>',
  search: '<circle cx="9.1" cy="9.1" r="5.6"/><path d="M16.5 16.5l-3.4-3.4"/>',
  plus: '<path d="M10 4.5v11M4.5 10h11"/>',
  import: '<path d="M10 3.5v8.8"/><path d="M6.6 9.2L10 12.6l3.4-3.4"/><path d="M4 15.5h12"/>',
  chevronLeft: '<path d="M12.2 4.8L7 10l5.2 5.2"/>',
  chevronRight: '<path d="M7.8 4.8L13 10l-5.2 5.2"/>',
  sidebar: '<rect x="3" y="4" width="14" height="12" rx="2.4"/><path d="M7.8 4v12"/>',
  undo: '<path d="M7.5 6.2L4 9.5l3.5 3.3"/><path d="M4.5 9.5h7.2a3.6 3.6 0 1 1 0 7.2H9.5"/>',
  redo: '<path d="M12.5 6.2L16 9.5l-3.5 3.3"/><path d="M15.5 9.5H8.3a3.6 3.6 0 1 0 0 7.2h2.2"/>',
  layers: '<path d="M10 3.2L17 6.8L10 10.4L3 6.8L10 3.2Z"/><path d="M3 10.5l7 3.6 7-3.6"/><path d="M3 13.8l7 3.6 7-3.6"/>',
  layout: '<rect x="3" y="4" width="14" height="12" rx="2.4"/><path d="M10 4v12"/>',
  layoutSingle: '<rect x="3" y="4" width="14" height="12" rx="2.4"/>',
  layoutT3: '<rect x="3" y="4" width="14" height="12" rx="2.4"/><path d="M10 4v12M3 10h7"/>',
  layoutCols3: '<rect x="3" y="4" width="14" height="12" rx="2.4"/><path d="M7.7 4v12M12.3 4v12"/>',
  layoutGrid: '<rect x="3" y="4" width="14" height="12" rx="2.4"/><path d="M10 4v12M3 10h14"/>',
  history: '<path d="M4.2 10a5.8 5.8 0 1 0 1.7-4.1L3.6 8"/><path d="M3.6 4.4V8h3.6"/><path d="M10 7.2V10l2.1 1.4"/>',
  download: '<path d="M10 3.5v8.5"/><path d="M6.8 8.8L10 12l3.2-3.2"/><path d="M3.8 14v1.3a1.5 1.5 0 0 0 1.5 1.5h9.4a1.5 1.5 0 0 0 1.5-1.5V14"/>',
  settings: '<circle cx="10" cy="10" r="2.7"/><path d="M10 3.2l1.2 1.8 2.1-.4.5 2.1 1.9 1-1 1.9 1 1.9-1.9 1-.5 2.1-2.1-.4L10 16.8l-1.2-1.8-2.1.4-.5-2.1-1.9-1 1-1.9-1-1.9 1.9-1 .5-2.1 2.1.4L10 3.2Z"/>',
  sun: '<circle cx="10" cy="10" r="3.4"/><path d="M10 2.8v1.6M10 15.6v1.6M2.8 10h1.6M15.6 10h1.6M4.9 4.9l1.2 1.2M13.9 13.9l1.2 1.2M15.1 4.9l-1.2 1.2M6.1 13.9l-1.2 1.2"/>',
  moon: '<path d="M15.6 12.2A6.2 6.2 0 0 1 7.8 4.4a6.2 6.2 0 1 0 7.8 7.8Z"/>',
  expand: '<path d="M4 8V4h4M16 8V4h-4M4 12v4h4M16 12v4h-4"/>',
  minimize: '<path d="M8 4v4H4M12 4v4h4M8 16v-4H4M12 16v-4h4"/>',
  doc: '<path d="M5.5 3.2h6.2l3.3 3.3v10.3a1.2 1.2 0 0 1-1.2 1.2H5.5a1.2 1.2 0 0 1-1.2-1.2V4.4a1.2 1.2 0 0 1 1.2-1.2Z"/><path d="M11.5 3.4V6.8h3.4M7.3 10.2h5.4M7.3 13.2h3.8"/>',
  pen: '<path d="M13.8 3.6l2.6 2.6-8.7 8.7-3.6 1 1-3.6 8.7-8.7Z"/>',
  note: '<rect x="3.5" y="3.5" width="13" height="13" rx="2.4"/><path d="M6.8 7.5h6.4M6.8 10.5h6.4M6.8 13.5h3.8"/>',
  lasso: '<ellipse cx="9.2" cy="8.5" rx="5.6" ry="3.8" stroke-dasharray="2.4 1.8"/><path d="M12.2 10.8l.5 5.4 1.6-1.5 1.8 1.9 1-1-1.8-1.8 1.7-1.1-4.8-1.9Z" fill="currentColor" stroke="none"/>',
  popout: '<path d="M11 4h5v5"/><path d="M16 4l-6.5 6.5"/><path d="M14.5 11.5v3a1.5 1.5 0 0 1-1.5 1.5H5.5A1.5 1.5 0 0 1 4 14.5V7a1.5 1.5 0 0 1 1.5-1.5h3"/>',
  margin: '<path d="M3.5 4.5v11M16.5 4.5v11"/><path d="M6.5 10h7"/><path d="M8.5 7.8L6.3 10l2.2 2.2M11.5 7.8L13.7 10l-2.2 2.2"/>',
  clip: '<rect x="4" y="5" width="12" height="10" rx="2" stroke-dasharray="2.5 2"/><path d="M7 3v2M10 3v2M13 3v2"/>',
  link: '<path d="M8.2 11.8l3.6-3.6"/><path d="M6.8 13.2l-1.3 1.3a2.6 2.6 0 1 1-3.7-3.7l2.2-2.2a2.6 2.6 0 0 1 3.7 0"/><path d="M13.2 6.8l1.3-1.3a2.6 2.6 0 1 1 3.7 3.7L16 11.4a2.6 2.6 0 0 1-3.7 0"/>',
  eye: '<path d="M2.5 10s2.8-4.5 7.5-4.5S17.5 10 17.5 10s-2.8 4.5-7.5 4.5S2.5 10 2.5 10Z"/><circle cx="10" cy="10" r="2.2"/>',
  eyeOff: '<path d="M3 10s2.6-4.2 7-4.2c1.2 0 2.3.3 3.2.8M17 10s-2.6 4.2-7 4.2c-1.2 0-2.3-.3-3.2-.8"/><path d="M3.8 3.8l12.4 12.4"/>',
  close: '<path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/>',
  check: '<path d="M4.8 10.4l3.5 3.5 6.9-7.4"/>',
  sliders: '<path d="M3.5 6h13M3.5 10h13M3.5 14h13"/><circle cx="7" cy="6" r="1.6" fill="var(--stage-backdrop)"/><circle cx="13" cy="10" r="1.6" fill="var(--stage-backdrop)"/><circle cx="8.5" cy="14" r="1.6" fill="var(--stage-backdrop)"/>',
  dial: '<circle cx="10" cy="10" r="6.8"/><path d="M10 5.4V8"/>',
  cloud: '<path d="M6.2 15.2h8a3.2 3.2 0 0 0 .5-6.4A4.6 4.6 0 0 0 6 7.8a3.4 3.4 0 0 0 .2 7.4Z"/>',
  bolt: '<path d="M11 2.8L4.8 11h4.7L9 17.2 15.2 9h-4.7L11 2.8Z"/>',
  cpu: '<rect x="5.5" y="5.5" width="9" height="9" rx="1.8"/><path d="M8 3v2.5M12 3v2.5M8 14.5V17M12 14.5V17M3 8h2.5M3 12h2.5M14.5 8H17M14.5 12H17"/>',
  scan: '<path d="M4 7V5.2A1.2 1.2 0 0 1 5.2 4H7M13 4h1.8A1.2 1.2 0 0 1 16 5.2V7M16 13v1.8a1.2 1.2 0 0 1-1.2 1.2H13M7 16H5.2A1.2 1.2 0 0 1 4 14.8V13"/><path d="M6.5 10h7"/>',
  info: '<circle cx="10" cy="10" r="7"/><path d="M10 9.2v4.2"/><circle cx="10" cy="6.6" r="0.8" fill="currentColor" stroke="none"/>',
  pouch: '<rect x="3.5" y="6.2" width="13" height="9.6" rx="2.4"/><path d="M7.5 6.2V5a2.5 2.5 0 0 1 5 0v1.2M3.8 10h12.4"/>',
  orb: '<circle cx="10" cy="10" r="6.2"/><circle cx="10" cy="10" r="2.2" fill="currentColor" stroke="none"/>',
  capsule: '<rect x="2.8" y="6.8" width="14.4" height="6.4" rx="3.2"/><circle cx="6.8" cy="10" r="1.2" fill="currentColor" stroke="none"/><circle cx="10" cy="10" r="1.2" fill="currentColor" stroke="none"/><circle cx="13.2" cy="10" r="1.2" fill="currentColor" stroke="none"/>',
  hand: '<path d="M7 10V5.2a1 1 0 0 1 2 0V9m0-4.8a1 1 0 0 1 2 0V9m0-3.8a1 1 0 0 1 2 0V10m0-2.5a1 1 0 0 1 2 0V12a5 5 0 0 1-5 5H9a4.5 4.5 0 0 1-4-2.5L3.8 12a1.1 1.1 0 0 1 1.8-1.2L7 12V10Z"/>',
  math: '<path d="M14.5 4.5H5.8l4.4 5.5-4.4 5.5h8.7"/>',
  reset: '<path d="M4.5 10a5.5 5.5 0 1 0 1.6-3.9L4 8.2"/><path d="M4 4.8v3.4h3.4"/>',
  palette: '<path d="M10 3.2a6.8 6.8 0 1 0 0 13.6h1.2a1.6 1.6 0 0 0 1.2-2.6 1.6 1.6 0 0 1 1.2-2.6h1.4A1.8 1.8 0 0 0 16.8 9.8 6.8 6.8 0 0 0 10 3.2Z"/><circle cx="7.4" cy="8.2" r="0.9" fill="currentColor" stroke="none"/><circle cx="10.2" cy="6.6" r="0.9" fill="currentColor" stroke="none"/><circle cx="13" cy="8.2" r="0.9" fill="currentColor" stroke="none"/>',
  splitH: '<rect x="3" y="4" width="14" height="12" rx="2.4"/><path d="M10 4v12"/>',
  splitV: '<rect x="3" y="4" width="14" height="12" rx="2.4"/><path d="M3 10h14"/>',
  importPage: '<rect x="4" y="3.5" width="12" height="13" rx="2"/><path d="M10 7v6M7.5 10.5L10 13l2.5-2.5"/>',
  user: '<circle cx="10" cy="7.2" r="3"/><path d="M4.5 16.4c.7-2.6 2.9-4.1 5.5-4.1s4.8 1.5 5.5 4.1"/>',
  globe: '<circle cx="10" cy="10" r="6.8"/><path d="M3.6 10h12.8M10 3.2c1.9 1.9 2.9 4.2 2.9 6.8S11.9 14.9 10 16.8C8.1 14.9 7.1 12.6 7.1 10S8.1 5.1 10 3.2Z"/>',
  keyboard: '<rect x="2.8" y="5.5" width="14.4" height="9" rx="2"/><path d="M6 8.5h1M9 8.5h2M13 8.5h1M6.5 11.5h7"/>',
  list: '<path d="M7.5 6h9M7.5 10h9M7.5 14h9"/><circle cx="4.5" cy="6" r="0.9" fill="currentColor" stroke="none"/><circle cx="4.5" cy="10" r="0.9" fill="currentColor" stroke="none"/><circle cx="4.5" cy="14" r="0.9" fill="currentColor" stroke="none"/>',
  magnet: '<path d="M5.5 4.5v5.5a4.5 4.5 0 0 0 9 0V4.5"/><path d="M5.5 7.5h2.6M11.9 7.5h2.6"/>',
};

export interface GlassIconProps extends SVGProps<SVGSVGElement> { name: GlassIconName; size?: number }
export function GlassIcon({ name, size = 20, className, ...props }: GlassIconProps) {
  return <svg aria-hidden="true" viewBox="0 0 20 20" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" className={className} {...props} dangerouslySetInnerHTML={{ __html: paths[name] }} />;
}

export const NibIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="nib" {...props} />;
export const Grid4Icon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="grid4" {...props} />;
export const TrayIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="tray" {...props} />;
export const ClockIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="clock" {...props} />;
export const StarIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="star" {...props} />;
export const TrashIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="trash" {...props} />;
export const FolderIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="folder" {...props} />;
export const SearchIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="search" {...props} />;
export const PlusIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="plus" {...props} />;
export const ImportIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="import" {...props} />;
export const ChevronLeftIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="chevronLeft" {...props} />;
export const ChevronRightIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="chevronRight" {...props} />;
export const SidebarIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="sidebar" {...props} />;
export const UndoIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="undo" {...props} />;
export const RedoIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="redo" {...props} />;
export const LayersIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="layers" {...props} />;
export const LayoutIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="layout" {...props} />;
export const LayoutSingleIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="layoutSingle" {...props} />;
export const LayoutT3Icon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="layoutT3" {...props} />;
export const LayoutCols3Icon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="layoutCols3" {...props} />;
export const LayoutGridIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="layoutGrid" {...props} />;
export const HistoryIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="history" {...props} />;
export const DownloadIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="download" {...props} />;
export const SettingsIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="settings" {...props} />;
export const SunIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="sun" {...props} />;
export const MoonIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="moon" {...props} />;
export const ExpandIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="expand" {...props} />;
export const MinimizeIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="minimize" {...props} />;
export const DocIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="doc" {...props} />;
export const PenIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="pen" {...props} />;
export const NoteIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="note" {...props} />;
export const LassoIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="lasso" {...props} />;
export const PopoutIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="popout" {...props} />;
export const MarginIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="margin" {...props} />;
export const ClipIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="clip" {...props} />;
export const LinkIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="link" {...props} />;
export const EyeIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="eye" {...props} />;
export const EyeOffIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="eyeOff" {...props} />;
export const CloseIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="close" {...props} />;
export const CheckIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="check" {...props} />;
export const SlidersIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="sliders" {...props} />;
export const DialIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="dial" {...props} />;
export const CloudIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="cloud" {...props} />;
export const BoltIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="bolt" {...props} />;
export const CpuIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="cpu" {...props} />;
export const ScanIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="scan" {...props} />;
export const InfoIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="info" {...props} />;
export const PouchIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="pouch" {...props} />;
export const OrbIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="orb" {...props} />;
export const CapsuleIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="capsule" {...props} />;
export const HandIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="hand" {...props} />;
export const MathIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="math" {...props} />;
export const ResetIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="reset" {...props} />;
export const PaletteIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="palette" {...props} />;
export const SplitHIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="splitH" {...props} />;
export const SplitVIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="splitV" {...props} />;
export const ImportPageIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="importPage" {...props} />;
export const UserIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="user" {...props} />;
export const GlobeIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="globe" {...props} />;
export const KeyboardIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="keyboard" {...props} />;
export const ListIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="list" {...props} />;
export const MagnetIcon = (props: Omit<GlassIconProps, 'name'>) => <GlassIcon name="magnet" {...props} />;
