import { browserUploadMime } from "@/domain/files/file-validation";
import type { Api } from "./model";
import type { ScanReceipt } from "./scan-progress";

export type UploadCompletion = (ScanReceipt | { status: "available"; scanId?: undefined }) & { sizeBytes?: number | string };

export async function completeUpload(api: Api, fileId: string): Promise<UploadCompletion> {
    const { data } = await api<UploadCompletion>(`/files/${fileId}/complete`, { method: "POST" });
    return data;
}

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
    return completeUpload(api, intent.fileId);
}
