/// <reference lib="webworker" />
import { prepareModel, type Model } from "./model-geometry";
import { UnreadableFile } from "./office-zip";
import { readStl } from "./stl";

export type ModelResult = { model: Model } | { error: string };
const scope = self as unknown as DedicatedWorkerGlobalScope;

// Keep the download as a Blob for Share. Decode it here, and transfer only GPU and picking data back.
scope.onmessage = async ({ data }: MessageEvent<Blob>) => {
  try {
    const bytes = new Uint8Array(await data.arrayBuffer());
    const model = prepareModel(readStl(bytes));
    const { positions, normals, indices, edges, boxes } = model;
    scope.postMessage({ model } satisfies ModelResult, [positions.buffer, normals.buffer, indices.buffer, edges.buffer, boxes.buffer]);
  } catch (failure) {
    const error = failure instanceof UnreadableFile ? failure.message : "This file couldn’t be shown.";
    scope.postMessage({ error } satisfies ModelResult);
  }
};
