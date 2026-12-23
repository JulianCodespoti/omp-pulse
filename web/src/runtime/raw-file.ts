import { readPairingToken } from "@/platform/browser-storage";
import { fetchWithDeadline } from "./request";

/** A whole file can be 64 MB over a phone's link; the ordinary read deadline is for JSON. */
const RAW_READ_TIMEOUT_MS = 180_000;

export class RawFileError extends Error {
  constructor(readonly status: number) {
    super(rawFileProblem(status));
    this.name = "RawFileError";
  }
}

function rawFileProblem(status: number): string {
  if (status === 404) return "This file is no longer on your computer.";
  if (status === 413) return "This file is too big to open here.";
  if (status === 403) return "This device isn’t allowed to open this file.";
  return `Couldn’t read this file (HTTP ${status}).`;
}

export function rawFileUrl(session: string, path: string): string {
  return `/api/raw?${new URLSearchParams({ session, path })}`;
}

/** The bytes of a file on the computer, as `/api/raw` serves them to this chat. */
export async function fetchRawFile(session: string, path: string, signal?: AbortSignal): Promise<Blob> {
  const response = await fetchWithDeadline(rawFileUrl(session, path), {
    headers: { Authorization: `Bearer ${readPairingToken()}` },
    signal,
  }, RAW_READ_TIMEOUT_MS);
  if (!response.ok) throw new RawFileError(response.status);
  return response.blob();
}

/** The bytes behind a picture already on this page (a `blob:` or `data:` address): what is marked and sent is what was looked at. */
export async function readPictureBlob(src: string): Promise<Blob> {
  return (await fetch(src)).blob();
}
