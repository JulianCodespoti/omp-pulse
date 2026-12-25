import {
  BoxIcon,
  FileArchiveIcon,
  FileCodeIcon,
  FileCogIcon,
  FileIcon,
  FileTextIcon,
  FilmIcon,
  GlobeIcon,
  ImageIcon,
  SheetIcon,
  type LucideIcon,
} from "lucide-react";

import { languageName } from "@/app/parts/SyntaxLine";
import { fileExtension, fileKind, type FileKind } from "@/domain/file-kind";

const BY_KIND: Partial<Record<FileKind, LucideIcon>> = {
  image: ImageIcon, svg: ImageIcon, pdf: FileTextIcon, markdown: FileTextIcon, word: FileTextIcon,
  sheet: SheetIcon, table: SheetIcon, model: BoxIcon, video: FilmIcon, page: GlobeIcon,
};
// What `FileKind` leaves as "text" or "document".
const BY_EXTENSION: Readonly<Record<string, LucideIcon>> = {
  json: FileCogIcon, jsonc: FileCogIcon, toml: FileCogIcon, yaml: FileCogIcon, yml: FileCogIcon,
  ini: FileCogIcon, env: FileCogIcon, lock: FileCogIcon,
  zip: FileArchiveIcon, tar: FileArchiveIcon, gz: FileArchiveIcon, tgz: FileArchiveIcon, "7z": FileArchiveIcon,
  txt: FileTextIcon, log: FileTextIcon,
};

/** The picture of what a file is, so that a list of files can be told apart before its names are read. */
export function fileIcon(name: string): LucideIcon {
  const extension = fileExtension(name);
  if (Object.hasOwn(BY_EXTENSION, extension)) return BY_EXTENSION[extension]!;
  return BY_KIND[fileKind(name)] ?? (languageName(extension) ? FileCodeIcon : FileIcon);
}
