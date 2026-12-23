import { useCallback, useState } from "react";

import { readPairingToken } from "../../platform/browser-storage";
import { fileSaveMode, saveBlob } from "../../platform/native-shell";
import { DaemonApi } from "../../runtime/rpc-client";
import { showErrorToast, showToast } from "../Notices";

export function useExportConversation(sessionPath: string | null) {
  // `/export` from the phone: omp renders the HTML, the phone saves it (a
  // download in a browser, the share sheet in the app).
  const [exporting, setExporting] = useState(false);
  const exportConversation = useCallback(async () => {
    if (!sessionPath) return;
    setExporting(true);
    try {
      const { blob, fileName } = await new DaemonApi(readPairingToken() ?? "").exportHtml(sessionPath);
      if (!fileSaveMode(fileName, blob.type)) {
        showToast("This device can't save files from the app", "warn");
        return;
      }
      await saveBlob(blob, fileName);
    } catch (e) {
      showErrorToast(e);
    } finally {
      setExporting(false);
    }
  }, [sessionPath]);
  return { exporting, exportConversation };
}
