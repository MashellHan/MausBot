export interface FileDropDataTransfer {
  types?: Iterable<string> | null;
  files?: Iterable<File> | null;
  items?: Iterable<{ kind: string; getAsFile(): File | null }> | null;
}

export function dataTransferHasFiles(dataTransfer: FileDropDataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.types) {
    for (const type of dataTransfer.types) {
      if (type === "Files") return true;
    }
  }
  if (dataTransfer.items) {
    for (const item of dataTransfer.items) {
      if (item.kind === "file") return true;
    }
  }
  if (dataTransfer.files) {
    for (const _ of dataTransfer.files) return true;
  }
  return false;
}

/** Chromium and Electron can expose dropped files via items while DataTransfer.files stays empty. */
export function dataTransferFiles(dataTransfer: FileDropDataTransfer | null | undefined): File[] {
  if (!dataTransfer) return [];
  const fromFiles = dataTransfer.files ? Array.from(dataTransfer.files) : [];
  if (!dataTransfer.items) return fromFiles;
  const fromItems: File[] = [];
  for (const item of dataTransfer.items) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) fromItems.push(file);
  }
  if (fromFiles.length === 0) return fromItems;
  if (fromItems.length === 0) return fromFiles;
  const result = [...fromFiles];
  const fileKey = (file: File) => `${file.name}\0${file.size}\0${file.lastModified}\0${file.type}`;
  const seen = new Set(fromFiles.map(fileKey));
  for (const file of fromItems) {
    if (result.includes(file)) continue;
    const key = fileKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(file);
  }
  return result;
}
