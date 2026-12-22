/** Files that are not photos: text joins the draft, a PDF is saved on the computer and referenced. */

export const UNSUPPORTED_FILE_COPY = "Only images, PDFs and text files can be attached.";
/** Mirrors MAX_BYTES in src/server/http/attachment.rs. */
const MAX_PDF_BYTES = 32 * 1024 * 1024;

const MAX_TEXT_FILE_BYTES = 256 * 1024;
const TEXT_FILE_EXTS = new Set([
  "txt", "md", "markdown", "log", "json", "jsonl", "yaml", "yml", "toml",
  "csv", "tsv", "xml", "html", "htm", "css", "scss", "js", "mjs", "cjs",
  "jsx", "ts", "mts", "tsx", "py", "rs", "go", "java", "kt", "kts", "c",
  "h", "cc", "cpp", "hpp", "sh", "bash", "zsh", "fish", "sql", "diff",
  "patch", "ini", "conf", "cfg", "env", "dockerfile", "makefile", "gradle",
]);

export function isTextAttachableFile(file: File): boolean {
  const mime = (file.type || "").toLowerCase();
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/x-sh" ||
    mime === "application/x-yaml"
  ) {
    return true;
  }
  const dot = file.name.lastIndexOf(".");
  if (dot > 0 && dot < file.name.length - 1) {
    const ext = file.name.slice(dot + 1).toLowerCase();
    return TEXT_FILE_EXTS.has(ext);
  }
  return false;
}

function formatAttachedTextBlock(name: string, content: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "") : "";
  const fence = content.includes("```") ? "~~~~" : "```";
  return `${fence}${ext} ${name}\n${content.replace(/\r\n/g, "\n").trimEnd()}\n${fence}`;
}

export function isPdfFile(file: File): boolean {
  return file.type.toLowerCase() === "application/pdf" || /\.pdf$/i.test(file.name);
}

/** Why a PDF cannot be sent, or null. */
export function pdfProblem(file: File): string | null {
  return file.size > MAX_PDF_BYTES ? `${file.name || "This PDF"} is over 32 MB. Try a smaller one.` : null;
}

/** Text files as fenced blocks for the draft, and why any were left out. */
export async function readTextFiles(files: readonly File[]): Promise<{ blocks: string[]; names: string[]; skipped: string[] }> {
  const blocks: string[] = [];
  const names: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    if (file.size > MAX_TEXT_FILE_BYTES) {
      skipped.push(`${file.name} is over 256 KB`);
      continue;
    }
    try {
      const content = await file.text();
      if (content.trim()) {
        blocks.push(formatAttachedTextBlock(file.name || "file.txt", content));
        names.push(file.name || "file.txt");
      }
    } catch {
      skipped.push(`could not read ${file.name}`);
    }
  }
  return { blocks, names, skipped };
}
