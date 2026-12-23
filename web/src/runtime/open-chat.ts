/**
 * Which chat is open, and which opening of it. Every unit of the session
 * controller asks here before it lets an answer change anything.
 *
 * An answer can arrive for a chat that has been left since, and the same chat
 * can be left and opened again while the answer is on its way. So a read keeps
 * the `generation` it was made in beside the path, and checks both.
 *
 * Only the controller changes these; everything else reads them.
 */
export class OpenChat {
  path: string | null = null;
  generation = 0;
  /** The controller has been retired. `resume` takes that back. */
  disposed = false;

  isCurrent(generation: number, path: string): boolean {
    return (
      !this.disposed &&
      generation === this.generation &&
      path === this.path
    );
  }
}
