// Blob download helper shared by the Launch and Report screens.
export const REVOKE_AFTER_MS = 10_000;

/** Save through a Blob and an object URL. The URL is revoked after a delay: revoking right after the click can cancel the download in some browsers. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const revoke = () => URL.revokeObjectURL(url);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch (e) {
    revoke();
    throw e;
  }
  setTimeout(revoke, REVOKE_AFTER_MS);
}
