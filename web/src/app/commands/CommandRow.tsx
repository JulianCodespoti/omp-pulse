import { Row } from "../ui/Row";

/**
 * A command's help as a short human phrase for a list row. omp writes
 * its descriptions for the terminal: a trailing period, a trailing
 * parenthetical about arguments ("Rename the current session (omit title to
 * generate)", "Manage SSH hosts (add, list, remove)") and the odd `<arg>`,
 * `[arg]` or `--flag`. The list shows what the command does; argument syntax
 * belongs to the input sheet that asks for it.
 */
export function displayDescription(text?: string): string | undefined {
  if (!text) return undefined;
  const phrase = text
    .trim()
    .replace(/\s+(?:<[^>]*>|\[[^\]]*\]|--[\w-]+)/g, "")
    .replace(/\s*\([^()]*\)\s*\.?$/, "")
    .replace(/[.:;,\s]+$/, "")
    .trim();
  return phrase || undefined;
}

/**
 * One slash command, shared by the palette and the inline slash menu so a
 * command reads the same in both: the name, what it does, and a live value (the
 * current model, context used) where a row's value goes. No icon: a group of
 * commands shares one source, so every row would draw the same picture.
 */
export function CommandRow({
  title, aliases, description, detail, selected, framed = false, onClick,
}: {
  title: string;
  aliases?: string;
  description?: string;
  detail?: string;
  selected?: boolean;
  /** In a sheet of commands the name is code: it is what you would type. */
  framed?: boolean;
  onClick: () => void;
}) {
  return (
    <Row
      testId="command-row"
      aria-label={[title, aliases, description, detail].filter(Boolean).join(". ")}
      selected={selected}
      onClick={onClick}
      title={
        <>
          <span data-testid="command-name" className={framed ? "font-mono text-code" : undefined}>{title}</span>
          {aliases ? <span data-testid="command-aliases" className="ml-2 text-meta text-tertiary">{aliases}</span> : null}
        </>
      }
      subtitle={description ? <span data-testid="command-description">{description}</span> : undefined}
      trailing={detail ? <span data-testid="command-detail">{detail}</span> : undefined}
    />
  );
}
