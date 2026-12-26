import { FolderInput } from 'lucide-react';
import { useRef, type RefObject } from 'react';
import { useI18n } from '../i18n';
import { LiquidPillButton } from '../ui/glass/LiquidPillButton';
import { extractFolderFiles, type FolderDropExtraction } from '../utils/folderDropImport';

export type ImportFolders = (extraction: Promise<FolderDropExtraction>, groupId?: string | null) => Promise<void>;

export function FolderImportInput({ input, onImport }: { input: RefObject<HTMLInputElement | null>; onImport: ImportFolders }) {
  return <input type="file" multiple hidden ref={(element) => {
    input.current = element;
    element?.setAttribute('webkitdirectory', '');
  }} onChange={({ currentTarget }) => {
    const files = Array.from(currentTarget.files ?? []);
    currentTarget.value = '';
    if (files.length) void onImport(Promise.resolve(extractFolderFiles(files)));
  }} />;
}

export function FolderImportPicker({ onImport, className }: { onImport: ImportFolders; className?: string }) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const openPicker = () => input.current?.click();
  const label = <><FolderInput size={14} strokeWidth={1.5} aria-hidden="true" />{t('library.importFolder')}</>;
  return <>
    {className === undefined ? (
      <LiquidPillButton variant="subtle" size="sm" bucket="lg-refract-pill-sm" onClick={openPicker}>{label}</LiquidPillButton>
    ) : (
      <button className={className} type="button" onClick={openPicker}>{label}</button>
    )}
    <FolderImportInput input={input} onImport={onImport} />
  </>;
}
