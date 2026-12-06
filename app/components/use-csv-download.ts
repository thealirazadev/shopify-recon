// Downloads an export from inside the embedded iframe. A plain link would
// arrive without the session token, so the file is fetched through App
// Bridge's fetch, which adds it, and saved from a blob. Errors arrive in the
// shared JSON envelope and are shown as a toast.

import { useAppBridge } from "@shopify/app-bridge-react";
import { useState } from "react";

import type { ApiErrorBody } from "~/lib/errors";

const FALLBACK_ERROR = "The export failed. Try again in a moment.";

export function useCsvDownload() {
  const shopify = useAppBridge();
  const [busy, setBusy] = useState(false);

  async function download(url: string) {
    setBusy(true);

    try {
      const response = await fetch(url);

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as ApiErrorBody | null;
        shopify.toast.show(body?.error.message ?? FALLBACK_ERROR, { isError: true });
        return;
      }

      const disposition = response.headers.get("Content-Disposition") ?? "";
      const anchor = document.createElement("a");
      anchor.href = URL.createObjectURL(await response.blob());
      anchor.download = /filename="([^"]+)"/.exec(disposition)?.[1] ?? "recon.csv";
      anchor.click();
      URL.revokeObjectURL(anchor.href);
    } catch {
      shopify.toast.show(FALLBACK_ERROR, { isError: true });
    } finally {
      setBusy(false);
    }
  }

  return { download, busy };
}
