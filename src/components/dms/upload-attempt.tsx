"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { FILE_ACCEPT, browserUploadMime } from "@/domain/files/file-validation";
import type { FileStatusFilter, UploadAttemptStatus } from "@/domain/files/file-record";
import { DialogClose, DialogShell } from "@/components/ui/dialog-shell";
import { Notice } from "./common";
import { errorText, fileName, type Api, type ApiError, type FileRow } from "./model";
import { ScanProgress, type ScanReceipt } from "./scan-progress";
import { sendUpload } from "./send-upload";

export const uploadStatusLabels: Record<FileStatusFilter, string> = {
    all: "ทั้งหมด",
    available: "พร้อมใช้",
    pending_upload: "ยังไม่ยืนยันอัปโหลด",
    failed: "อัปโหลดไม่สำเร็จ",
};

export type UploadAttemptRow = FileRow & { status: UploadAttemptStatus };
export type UploadAttemptAction = "retry" | "discard";
export function isUploadAttempt(file: FileRow): file is UploadAttemptRow {
    return file.status === "failed" || file.status === "pending_upload";
}

export function UploadAttemptActions({ file, onAction }: {
    file: UploadAttemptRow;
    onAction: (file: UploadAttemptRow, action: UploadAttemptAction) => void;
}) {
    return (
        <div className="upload-attempt-actions">
            <small className="upload-attempt-status" data-state={file.status}>{uploadStatusLabels[file.status]}</small>
            <div>
                <button className="secondary" aria-label={`อัปโหลดใหม่ ${fileName(file)}`} onClick={() => onAction(file, "retry")}>
                    อัปโหลดใหม่
                </button>
                <button className="danger-text" aria-label={`ลบรายการ ${fileName(file)}`} onClick={() => onAction(file, "discard")}>
                    ลบรายการ
                </button>
            </div>
        </div>
    );
}

export function UploadAttemptDialog({ api, file, action, onClose, onRemoved, onRefresh, fallbackFocus }: {
    api: Api;
    file: UploadAttemptRow;
    action: UploadAttemptAction;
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
    const fileInputId = useId();
    const retry = action === "retry";
    const title = retry ? "อัปโหลดใหม่" : "ลบรายการอัปโหลด";

    async function submit(event: FormEvent) {
        event.preventDefault();
        if (busy.current || replaced || stale || (retry && !selected)) return;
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
        <DialogShell open title={title} size="confirm" dirty={false} busy={Boolean(stage)}
            initialFocus="cancel" fallbackFocus={fallbackFocus} onOpenChange={(open) => { if (!open) onClose(); }}>
            <h2>{title}</h2>
            <p className="upload-attempt-filename"><strong>{fileName(file)}</strong></p>
            <form onSubmit={(event) => void submit(event)}>
                {retry && !replaced && (
                    <>
                        <p>{file.status === "pending_upload"
                            ? "เมื่อสร้างรายการใหม่แล้ว การอัปโหลดรอบเดิมจะถูกยกเลิก"
                            : "เลือกไฟล์จากเครื่องเพื่อส่งไปยังหน่วยงานและโฟลเดอร์เดิม"}</p>
                        <label htmlFor={fileInputId}>เลือกไฟล์ที่จะอัปโหลดใหม่</label>
                        <input id={fileInputId} type="file" accept={FILE_ACCEPT} disabled={Boolean(stage) || stale}
                            onChange={(event) => { setSelected(event.target.files?.[0] ?? null); setError(""); }} />
                    </>
                )}
                {!retry && <p>รายการจะถูกนำออกจากหน้าเอกสาร ระบบจะเก็บกวาดไฟล์และคืนพื้นที่ที่จองไว้ตามรอบของ worker</p>}
                {stage && <p role="status">{stage}</p>}
                {receipt && <ScanProgress api={api} receipt={receipt} onResult={(result) => { setReceipt(result); onRefresh(); }} />}
                {ready && <Notice tone="success">ไฟล์พร้อมใช้</Notice>}
                {error && <Notice tone="danger">{error}</Notice>}
                <div className="dialog-actions">
                    <DialogClose asChild>
                        <button ref={closeButton} type="button" className="secondary" disabled={Boolean(stage)} data-cancel>
                            {replaced || stale ? "ปิด" : "ยกเลิก"}
                        </button>
                    </DialogClose>
                    {!replaced && !stale && (
                        <button type="submit" className={retry ? "primary" : "danger"} disabled={Boolean(stage) || (retry && !selected)}>
                            {retry ? "เริ่มอัปโหลดใหม่" : "ยืนยันลบรายการ"}
                        </button>
                    )}
                </div>
            </form>
        </DialogShell>
    );
}
