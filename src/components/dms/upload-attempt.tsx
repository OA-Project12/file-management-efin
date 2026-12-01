"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { FILE_ACCEPT, browserUploadMime } from "@/domain/files/file-validation";
import type { FileStatusFilter, UploadAttemptStatus } from "@/domain/files/file-record";
import { DialogClose, DialogShell } from "@/components/ui/dialog-shell";
import { Notice } from "./common";
import { errorText, fileName, type Api, type ApiError, type FileRow } from "./model";
import { ScanProgress, scanPending, type ScanReceipt } from "./scan-progress";
import { completeUpload, sendUpload, type UploadCompletion } from "./send-upload";

export const uploadStatusLabels: Record<FileStatusFilter, string> = {
    all: "ทั้งหมด",
    available: "พร้อมใช้",
    pending_upload: "ยังไม่ยืนยันอัปโหลด",
    failed: "อัปโหลดไม่สำเร็จ",
};

export type UploadAttemptRow = FileRow & { status: UploadAttemptStatus };
export type UploadAttemptAction = "retry" | "discard";
export type OriginalUploadCheck =
    | { state: "checking" }
    | { state: "choose" | "retry" | "stale"; message: string }
    | { state: "confirmed"; completion: UploadCompletion };

export async function checkOriginalUpload(api: Api, fileId: string): Promise<OriginalUploadCheck> {
    try {
        const completion = await completeUpload(api, fileId);
        if (completion?.status === "available" ||
            (completion?.scanId && (scanPending(completion) || ["quarantined", "scan_failed"].includes(completion.status)))) {
            return { state: "confirmed", completion };
        }
        throw new Error("Unexpected upload status");
    } catch (cause) {
        const error = cause as ApiError | undefined;
        if (error?.status === 409 && error.code === "object_not_found") {
            return { state: "choose", message: "ระบบยังไม่พบไฟล์เดิมในพื้นที่จัดเก็บ กรุณาเลือกไฟล์เพื่ออัปโหลดใหม่" };
        }
        if (error?.status === 410 && error.code === "upload_intent_expired") {
            return { state: "choose", message: "คำขออัปโหลดเดิมหมดอายุแล้ว กรุณาเลือกไฟล์เพื่ออัปโหลดใหม่" };
        }
        if ([401, 403, 404, 413, 415].includes(error?.status ?? 0) ||
            ["upload_not_pending", "upload_attempt_conflict", "upload_size_exceeds_reservation", "department_quota_exceeded"].includes(error?.code ?? "")) {
            const message = error?.code === "upload_not_pending"
                ? "สถานะการอัปโหลดเปลี่ยนแล้ว กรุณาตรวจรายการเอกสารล่าสุด"
                : errorText(cause);
            return { state: "stale", message };
        }
        return { state: "retry", message: errorText(cause) };
    }
}

export function isUploadAttempt(file: FileRow): file is UploadAttemptRow {
    return file.status === "failed" || file.status === "pending_upload";
}

export function UploadAttemptActions({ file, onAction }: {
    file: UploadAttemptRow;
    onAction: (file: UploadAttemptRow, action: UploadAttemptAction) => void;
}) {
    const uploadLabel = file.status === "pending_upload" ? "ดำเนินการอัปโหลดต่อ" : "อัปโหลดใหม่";
    return (
        <div className="upload-attempt-actions">
            <small className="upload-attempt-status" data-state={file.status}>{uploadStatusLabels[file.status]}</small>
            <div>
                <button className="secondary" aria-label={`${uploadLabel} ${fileName(file)}`} onClick={() => onAction(file, "retry")}>
                    {uploadLabel}
                </button>
                <button className="danger-text" aria-label={`ลบรายการ ${fileName(file)}`} onClick={() => onAction(file, "discard")}>
                    ลบรายการ
                </button>
            </div>
        </div>
    );
}

export function UploadAttemptDialog({ api, file, action, original, onCheckAgain, onClose, onRemoved, onRefresh, fallbackFocus }: {
    api: Api;
    file: UploadAttemptRow;
    action: UploadAttemptAction;
    original?: OriginalUploadCheck;
    onCheckAgain: () => void;
    onClose: () => void;
    onRemoved: () => void;
    onRefresh: () => void;
    fallbackFocus: () => HTMLElement | null;
}) {
    const [selected, setSelected] = useState<File | null>(null);
    const [stage, setStage] = useState("");
    const [error, setError] = useState("");
    const [replaced, setReplaced] = useState(false);
    const [receipt, setReceipt] = useState<ScanReceipt | null>(null);
    const [ready, setReady] = useState(false);
    const [stale, setStale] = useState(false);
    const busy = useRef(false);
    const closeButton = useRef<HTMLButtonElement>(null);
    const checkButton = useRef<HTMLButtonElement>(null);
    const checkStatus = useRef<HTMLParagraphElement>(null);
    const fileInput = useRef<HTMLInputElement>(null);
    const fileInputId = useId();
    const retry = action === "retry";
    const originalState = original?.state;
    const checking = originalState === "checking";
    const chooseFile = retry && (!original || originalState === "choose");
    const confirmed = original?.state === "confirmed" ? original.completion : undefined;
    const scan = receipt ?? (confirmed?.scanId ? confirmed : undefined);
    const title = original ? "ดำเนินการอัปโหลดต่อ" : retry ? "อัปโหลดใหม่" : "ลบรายการอัปโหลด";

    useEffect(() => {
        if (originalState === "checking") checkStatus.current?.focus();
        if (originalState === "choose") fileInput.current?.focus();
        if (originalState === "retry") checkButton.current?.focus();
        if (originalState === "confirmed" || originalState === "stale") closeButton.current?.focus();
    }, [originalState]);

    async function submit(event: FormEvent) {
        event.preventDefault();
        if (busy.current || replaced || stale || (retry && (!chooseFile || !selected))) return;
        busy.current = true;
        setError("");
        setStage(retry ? "กำลังเตรียมอัปโหลด" : "กำลังลบรายการ");
        let committed = false;
        try {
            if (!retry) {
                await api(`/files/${file.id}/discard-upload`, { method: "POST" });
                onRemoved();
                onClose();
                return;
            }
            if (!selected) return;
            const contentType = browserUploadMime(selected);
            const { data: intent } = await api<{ fileId: string; signedUrl: string }>(`/files/${file.id}/retry-upload`, {
                method: "POST",
                body: JSON.stringify({ originalName: selected.name, contentType, sizeBytes: selected.size }),
            });
            committed = true;
            setReplaced(true);
            onRemoved();
            setStage("กำลังอัปโหลด");
            const completed = await sendUpload(api, intent, selected, () => setStage("กำลังยืนยันไฟล์"));
            if (completed.scanId) setReceipt(completed);
            else if (completed.status === "available") setReady(true);
            else throw new Error("Unexpected upload status");
            onRefresh();
        } catch (cause) {
            setError(committed ? `${errorText(cause)} กรุณาตรวจสถานะของรายการใหม่ในหน้าเอกสาร` : errorText(cause));
            if (committed || [404, 409].includes((cause as ApiError).status ?? 0)) {
                const code = (cause as ApiError).code;
                if (!committed && (code === "upload_attempt_conflict" || code === "file_not_found")) setStale(true);
                onRefresh();
            }
        } finally {
            busy.current = false;
            setStage("");
            if (committed) requestAnimationFrame(() => closeButton.current?.focus());
        }
    }

    return (
        <DialogShell open title={title} size="confirm" dirty={false} busy={checking || Boolean(stage)}
            initialFocus={checking ? undefined : "cancel"} fallbackFocus={fallbackFocus} onOpenChange={(open) => { if (!open) onClose(); }}>
            <h2>{title}</h2>
            <p className="upload-attempt-filename"><strong>{fileName(file)}</strong></p>
            <form onSubmit={(event) => void submit(event)}>
                {chooseFile && !replaced && (
                    <>
                        {original?.state === "choose" && <Notice tone="warning">{original.message}</Notice>}
                        <p>{file.status === "pending_upload"
                            ? "เมื่อสร้างรายการใหม่แล้ว การอัปโหลดรอบเดิมจะถูกยกเลิก"
                            : "เลือกไฟล์จากเครื่องเพื่อส่งไปยังหน่วยงานและโฟลเดอร์เดิม"}</p>
                        <label htmlFor={fileInputId}>เลือกไฟล์ที่จะอัปโหลดใหม่</label>
                        <input ref={fileInput} id={fileInputId} type="file" accept={FILE_ACCEPT} disabled={Boolean(stage) || stale}
                            onChange={(event) => { setSelected(event.target.files?.[0] ?? null); setError(""); }} />
                    </>
                )}
                {!retry && <p>รายการจะถูกนำออกจากหน้าเอกสาร ระบบจะเก็บกวาดไฟล์และคืนพื้นที่ที่จองไว้ตามรอบของ worker</p>}
                {checking && <p ref={checkStatus} tabIndex={-1} role="status">กำลังตรวจไฟล์เดิม</p>}
                {stage && <p role="status">{stage}</p>}
                {scan && <ScanProgress api={api} receipt={scan} onResult={(result) => { setReceipt(result); onRefresh(); }} />}
                {(ready || (confirmed?.status === "available" && !scan)) && <Notice tone="success">ไฟล์พร้อมใช้</Notice>}
                {(original?.state === "retry" || original?.state === "stale") && <Notice tone="danger">{original.message}</Notice>}
                {error && <Notice tone="danger">{error}</Notice>}
                <div className="dialog-actions">
                    <DialogClose asChild>
                        <button ref={closeButton} type="button" className="secondary" disabled={checking || Boolean(stage)} data-cancel>
                            {replaced || stale || confirmed || originalState === "stale" ? "ปิด" : "ยกเลิก"}
                        </button>
                    </DialogClose>
                    {originalState === "retry" && (
                        <button ref={checkButton} type="button" className="primary" onClick={onCheckAgain}>ตรวจอีกครั้ง</button>
                    )}
                    {!replaced && !stale && (!retry || chooseFile) && (
                        <button type="submit" className={retry ? "primary" : "danger"} disabled={Boolean(stage) || (retry && !selected)}>
                            {retry ? "เริ่มอัปโหลดใหม่" : "ยืนยันลบรายการ"}
                        </button>
                    )}
                </div>
            </form>
        </DialogShell>
    );
}
