import { browserUploadMime } from "@/domain/files/file-validation";
import type { Api } from "./model";
import type { ScanReceipt } from "./scan-progress";

export async function sendUpload(
    api: Api,
    intent: { fileId: string; signedUrl: string },
    file: File,
    onSent: () => void,
) {
    const response = await fetch(intent.signedUrl, {
        method: "PUT",
        headers: { "Content-Type": browserUploadMime(file) },
        body: file,
    });
    if (!response.ok) throw Object.assign(new Error("Storage upload failed"), { code: "storage_send_failed" });
    onSent();
    const result = await api<ScanReceipt & { sizeBytes?: number | string }>(`/files/${intent.fileId}/complete`, { method: "POST" });
    return result.data;
}
