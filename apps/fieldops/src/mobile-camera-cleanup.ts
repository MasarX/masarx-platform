/**
 * Best-effort deletion of the temporary camera file returned by `takePictureAsync`
 * after its `base64` bytes have been read into memory.
 */
export async function deleteTemporaryCameraPhoto(photo: unknown): Promise<boolean> {
  if (!photo || typeof photo !== "object") return false;
  const uri = (photo as { uri?: unknown }).uri;
  if (typeof uri !== "string") return false;
  const trimmed = uri.trim();
  if (!trimmed.startsWith("file://")) return false;
  try {
    const fsModule = (await import("expo-file-system")) as unknown as {
      File?: new (uri: string) => { exists?: boolean; delete: () => void };
      deleteAsync?: (fileUri: string, options?: { idempotent?: boolean }) => Promise<void>;
    };
    if (typeof fsModule.File === "function") {
      const file = new fsModule.File(trimmed);
      if (file.exists !== false) {
        file.delete();
        return true;
      }
      return false;
    }
    if (typeof fsModule.deleteAsync === "function") {
      await fsModule.deleteAsync(trimmed, { idempotent: true });
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
