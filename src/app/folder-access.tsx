"use client";

import { LoadingSkeleton } from "@/components/dms/loading";

import { DialogClose, DialogShell } from "@/components/ui/dialog-shell";
import { errorText } from "@/components/dms/model";

import { useEffect, useState } from "react";

type Api = (path: string, init?: RequestInit) => Promise<unknown>;
type User = {
    userId: string;
    email: string | null;
    status: string;
    isTenantAdmin: boolean;
    departmentGrants: { departmentId: string }[];
};
type Props = {
    folderId: string;
    departmentId: string;
    api: Api;
    onClose: () => void;
    onSaved: () => void;
    onNotice: (message: string) => void;
};

export function FolderAccess({ folderId, departmentId, api, onClose, onSaved, onNotice }: Props) {
    const [visibility, setVisibility] = useState<"department" | "restricted">("department");
    const [userIds, setUserIds] = useState<string[]>([]);
    const [users, setUsers] = useState<User[]>([]);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [loadError, setLoadError] = useState("");
    const [saveError, setSaveError] = useState("");
    const [revision, setRevision] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        async function load() {
            try {
                const access = (await api(`/folders/${folderId}/access`, { signal })) as {
                    data: { visibility: "department" | "restricted"; userIds: string[] };
                };
                const members: User[] = [];
                let page: number | null = 1;
                while (page !== null && !signal.aborted) {
                    const response = (await api(`/users?page=${page}`, { signal })) as {
                        data: { items: User[]; nextPage: number | null };
                    };
                    members.push(...response.data.items);
                    page = response.data.nextPage;
                }
                if (signal.aborted) return;
                const eligible = members.filter(
                    (member) =>
                        member.status === "active" &&
                        !member.isTenantAdmin &&
                        member.departmentGrants.some((grant) => grant.departmentId === departmentId),
                );
                setVisibility(access.data.visibility);
                setUserIds(access.data.userIds.filter((id) => eligible.some((member) => member.userId === id)));
                setUsers(eligible);
            } catch (error) {
                if (!signal.aborted) setLoadError(errorText(error));
            } finally {
                if (!signal.aborted) setLoading(false);
            }
        }
        void load();
        return () => controller.abort();
    }, [api, departmentId, folderId, revision]);

    async function save() {
        if (busy) return;
        if (userIds.length > 100) {
            setSaveError("เลือกผู้ใช้ได้ไม่เกิน 100 คน");
            return;
        }
        setBusy(true);
        setSaveError("");
        try {
            await api(`/folders/${folderId}/access`, {
                method: "PATCH",
                body: JSON.stringify({
                    visibility,
                    userIds: visibility === "restricted" ? userIds : [],
                }),
            });
            onNotice("บันทึกสิทธิ์โฟลเดอร์แล้ว");
            onSaved();
        } catch (error) {
            setSaveError(errorText(error));
        } finally {
            setBusy(false);
        }
    }

    return (
        <DialogShell
            open
            busy={busy}
            onOpenChange={(open) => {
                if (!open) onClose();
            }}
            title="จัดการสิทธิ์โฟลเดอร์"
            size="wide"
        >
            <section className="folder-access-dialog">
                <h2>สิทธิ์โฟลเดอร์</h2>
                {loading ? (
                    <LoadingSkeleton layout="form" rows={2} label="กำลังโหลดสิทธิ์โฟลเดอร์…" />
                ) : loadError ? (
                    <div className="state-panel error-state" role="alert">
                        <p>{loadError}</p>
                        <button
                            className="secondary"
                            onClick={() => {
                                setLoading(true);
                                setLoadError("");
                                setRevision((value) => value + 1);
                            }}
                        >
                            ลองใหม่
                        </button>
                    </div>
                ) : (
                    <>
                        <label>
                            การมองเห็น{" "}
                            <select
                                aria-label="การมองเห็น"
                                value={visibility}
                                onChange={(event) => setVisibility(event.target.value as "department" | "restricted")}
                            >
                                <option value="department">ทุกคนในหน่วยงาน</option>
                                <option value="restricted">จำกัดผู้เข้าถึง</option>
                            </select>
                        </label>
                        <p className="form-help">
                            โหมดทุกคนในหน่วยงานไม่ได้ยกเลิกข้อจำกัดของโฟลเดอร์แม่ สิทธิ์ในแต่ละโฟลเดอร์ไม่เพิ่มบทบาทการเขียน
                        </p>
                        {visibility === "restricted" && (
                            <>
                                <p>
                                    ผู้ใช้ต้องมีสิทธิ์ระดับหน่วยงานและทุกโฟลเดอร์แม่ด้วย ผู้ดูแลองค์กรเข้าถึงได้เสมอ
                                    รายชื่อที่เลือกยังต้องผ่านการตรวจสิทธิ์โฟลเดอร์แม่เมื่อบันทึก
                                </p>
                                {userIds.length === 0 && (
                                    <p className="field-error">
                                        ยังไม่ได้เลือกผู้ใช้ สมาชิกทั่วไปจะเข้าโฟลเดอร์นี้ไม่ได้ ผู้ดูแลองค์กรยังเข้าถึงได้
                                    </p>
                                )}
                                <div className="folder-access-users">
                                    {users.map((user) => (
                                        <label key={user.userId}>
                                            <input
                                                type="checkbox"
                                                checked={userIds.includes(user.userId)}
                                                onChange={(event) =>
                                                    setUserIds((current) =>
                                                        event.target.checked
                                                            ? [...current, user.userId]
                                                            : current.filter((id) => id !== user.userId),
                                                    )
                                                }
                                            />
                                            {user.email ?? user.userId}
                                        </label>
                                    ))}
                                    {users.length === 0 && <p>ไม่มีผู้ใช้ที่ได้รับสิทธิ์ในหน่วยงานนี้</p>}
                                </div>
                            </>
                        )}
                        {saveError && (
                            <p className="field-error" role="alert">
                                {saveError}
                            </p>
                        )}
                        <div className="folder-access-actions">
                            <DialogClose asChild>
                                <button className="secondary" disabled={busy}>
                                    ยกเลิก
                                </button>
                            </DialogClose>
                            <button className="primary" disabled={busy} onClick={() => void save()}>
                                {busy ? "กำลังบันทึก…" : "บันทึก"}
                            </button>
                        </div>
                    </>
                )}
            </section>
        </DialogShell>
    );
}
