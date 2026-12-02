"use client";
import { invalidateRequest } from "@/components/dms/model";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
    ChevronRight,
    Ellipsis,
    Eye,
    FileText,
    FolderClosed,
    Plus,
    RefreshCw,
    Search,
    ShieldCheck,
    SlidersHorizontal,
    Upload,
    X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DialogClose, DialogShell } from "@/components/ui/dialog-shell";
import { normalizeFileSearchQuery } from "@/domain/files/file-search-query";
import { fileStatusFilters, isFileStatusFilter, type FileStatusFilter } from "@/domain/files/file-record";
import type { Api, ApiError, Department, FileRow, Folder, Scope } from "./model";
import { canWrite, errorText, fileName, fileSize, formatDate, isDenied, roleLabel } from "./model";
import { Notice, StatePanel } from "./common";
import { LoadingSkeleton, UpdatingStatus } from "./loading";
import { FolderExplorer } from "./shell";
import {
    checkOriginalUpload,
    isUploadAttempt,
    UploadAttemptActions,
    UploadAttemptDialog,
    uploadStatusLabels,
    type OriginalUploadCheck,
    type UploadAttemptAction,
    type UploadAttemptRow,
} from "./upload-attempt";

type Filters = {
    q: string;
    tag: string;
    contentType: string;
    createdFrom: string;
    createdTo: string;
};
const empty: Filters = {
    q: "",
    tag: "",
    contentType: "",
    createdFrom: "",
    createdTo: "",
};
type Props = {
    api: Api;
    scope: Scope;
    departments: Department[];
    fileRevision: number;
    folderRevision: number;
    canManageFolders: boolean;
    writeAllowed: boolean;
    onDepartment: (id: string) => void;
    onAll: () => void;
    onFolder: (folder: Folder) => void;
    onFolderScope: (scope: Scope) => void;
    onUpload: () => void;
    onCreateFolder: () => void;
    onCreateDepartment: () => void;
    onFolderAccess: () => void;
    onFile: (file: FileRow, preview?: boolean) => void;
    onFolders: (folders: Folder[]) => void;
    selectedFileId?: string;
};

function fileKind(file: FileRow) {
    const mime = file.contentType;
    if (mime === "application/pdf") return "PDF";
    if (mime === "image/jpeg") return "JPG";
    if (mime === "image/png") return "PNG";
    return /\.([\w]{1,8})$/.exec(file.originalName ?? "")?.[1].toUpperCase() ?? "ไฟล์";
}

function FileKindIcon({ file }: { file: FileRow }) {
    return (
        <span className="file-kind" data-kind={fileKind(file)} aria-hidden="true">
            <FileText />
        </span>
    );
}
export function FilesWorkspace(props: Props) {
    const { api, scope, fileRevision, folderRevision, onFolders } = props;
    const [results, setItems] = useState<FileRow[]>([]),
        [folderList, setFolderList] = useState<{ key: string; items: Folder[] } | null>(null),
        [nextCursor, setCursor] = useState<string | null>(null);
    const [request, setRequest] = useState<"load" | "more" | null>("load"),
        [requestKey, setRequestKey] = useState<string | null>(null),
        [resultsKey, setResultsKey] = useState<string | null>(null),
        [fileError, setError] = useState(""),
        [feedback, setFeedback] = useState("");
    const [applied, setApplied] = useState<Filters>(empty),
        [draft, setDraft] = useState<Filters>(empty),
        [queryError, setQueryError] = useState("");
    const [filterOpen, setFilterOpen] = useState(false),
        [filterError, setFilterError] = useState("");
    const [departmentPicker, setDepartmentPicker] = useState(false),
        [target, setTarget] = useState("");
    const [previousPositions, setPreviousPositions] = useState(false);
    const [status, setStatus] = useState<FileStatusFilter>("all");
    const [uploadAttempt, setUploadAttempt] = useState<{
        file: UploadAttemptRow;
        action: UploadAttemptAction;
        original?: OriginalUploadCheck;
    } | null>(null);
    const checkingUpload = useRef(false);
    const [explorerOpen, setExplorerOpen] = useState(false);
    const [actionsOpen, setActionsOpen] = useState(false);
    const [folderBusy, setFolderLoading] = useState(false),
        [folderKey, setFolderKey] = useState<string | null>(null),
        [folderError, setFolderError] = useState(""),
        [folderRetry, setFolderRetry] = useState(0);
    const [deniedSearch, setDeniedSearch] = useState<string | null>(null),
        [folderDenied, setFolderDenied] = useState(false);
    const serial = useRef(0),
        input = useRef<HTMLInputElement>(null);
    const department = props.departments.find((d) => d.id === scope.departmentId);
    const writers = props.writeAllowed ? props.departments.filter(canWrite) : [];
    const showUploadStatuses = scope.departmentId ? props.writeAllowed && canWrite(department) : writers.length > 0;
    const statusFilter = showUploadStatuses ? status : undefined;
    const folderScope = JSON.stringify([scope.departmentId, scope.folderId]);
    const searchKey = JSON.stringify([folderScope, applied, statusFilter]);
    const scopeDenied = deniedSearch === searchKey || (folderKey === folderScope && folderDenied);
    const writer = props.writeAllowed && canWrite(department) && !scopeDenied;
    const hasResults = requestKey === searchKey && resultsKey === searchKey;
    const items = hasResults ? results : [];
    const cursor = hasResults ? nextCursor : null;
    const error = requestKey === searchKey ? fileError : "";
    const loading = requestKey !== searchKey || request !== null;
    const loadingMore = requestKey === searchKey && request === "more";
    const folderLoading = Boolean(scope.departmentId) && (folderKey !== folderScope || folderBusy);
    const load = useCallback(
        async function run(next: string | null = null) {
            const id = ++serial.current;
            setRequestKey(searchKey);
            setRequest(next ? "more" : "load");
            setResultsKey((current) => current === searchKey ? current : null);
            setError("");
            try {
                const body: Record<string, unknown> = {
                    limit: 25,
                    cursor: next,
                    ...Object.fromEntries(Object.entries(applied).filter(([, value]) => Boolean(value))),
                };
                if (scope.departmentId) body.departmentId = scope.departmentId;
                if (scope.folderId) body.folderId = scope.folderId;
                if (statusFilter) body.status = statusFilter;
                if (next) body.cursor = next;
                const response = await api<{
                    items: FileRow[];
                    nextCursor: string | null;
                }>("/files/search", { method: "POST", body: JSON.stringify(body) });
                if (id !== serial.current) return;
                setDeniedSearch(null);
                setResultsKey(searchKey);
                setItems((previous) =>
                    next
                        ? [...previous, ...response.data.items.filter((file) => !previous.some((old) => old.id === file.id))]
                        : response.data.items,
                );
                setCursor(response.data.nextCursor);
            } catch (cause) {
                if (id !== serial.current) return;
                if (next && (cause as ApiError).code === "invalid_cursor") {
                    setFeedback("รายการเปลี่ยนแล้ว เริ่มแสดงจากรายการแรก");
                    await run();
                    return;
                }
                setError(errorText(cause));
                if (isDenied(cause)) {
                    setDeniedSearch(searchKey);
                    setResultsKey(null);
                    setItems([]);
                    setCursor(null);
                }
            } finally {
                if (id === serial.current) setRequest(null);
            }
        },
        [api, scope.departmentId, scope.folderId, applied, statusFilter, searchKey],
    );
    async function checkUpload(file: UploadAttemptRow) {
        if (checkingUpload.current) return;
        checkingUpload.current = true;
        setUploadAttempt({ file, action: "retry", original: { state: "checking" } });
        try {
            const original = await checkOriginalUpload(api, file.id);
            setUploadAttempt({ file, action: "retry", original });
            if (original.state === "confirmed") setItems((previous) => previous.filter((row) => row.id !== file.id));
            if (original.state === "confirmed" || original.state === "stale") void load();
        } finally {
            checkingUpload.current = false;
        }
    }

    function openUploadAttempt(file: UploadAttemptRow, action: UploadAttemptAction) {
        if (uploadAttempt || checkingUpload.current) return;
        setFeedback("");
        if (action === "retry" && file.status === "pending_upload") void checkUpload(file);
        else setUploadAttempt({ file, action });
    }

    useEffect(() => {
        const timer = setTimeout(() => void load(), 0);
        return () => {
            clearTimeout(timer);
            invalidateRequest(serial);
        };
    }, [load, fileRevision]);
    useEffect(() => {
        let active = true;
        const controller = new AbortController();
        if (!scope.departmentId) {
            const timer = setTimeout(() => {
                setFolderList(null);
                onFolders([]);
                setFolderLoading(false);
                setFolderError("");
                setFolderDenied(false);
            }, 0);
            return () => clearTimeout(timer);
        }
        const query = new URLSearchParams({ departmentId: scope.departmentId });
        if (scope.folderId) query.set("parentFolderId", scope.folderId);
        const timer = setTimeout(() => {
            setFolderLoading(true);
            setFolderError("");
            void api<{ items: Folder[] }>(`/folders?${query}`, {
                signal: controller.signal,
            })
                .then((response) => {
                    if (active) {
                        setFolderList({ key: folderScope, items: response.data.items });
                        onFolders(response.data.items);
                        setFolderDenied(false);
                    }
                })
                .catch((cause) => {
                    if (active) {
                        setFolderError(errorText(cause));
                        setFolderDenied(isDenied(cause));
                        if (isDenied(cause)) {
                            setFolderList(null);
                            onFolders([]);
                        }
                    }
                })
                .finally(() => {
                    if (active) {
                        setFolderKey(folderScope);
                        setFolderLoading(false);
                    }
                });
        }, 0);
        return () => {
            active = false;
            clearTimeout(timer);
            controller.abort();
        };
    }, [api, scope.departmentId, scope.folderId, folderScope, folderRevision, onFolders, folderRetry]);
    function apply(event?: FormEvent) {
        event?.preventDefault();
        let q: string;
        try {
            q = normalizeFileSearchQuery(draft.q);
        } catch {
            setQueryError("ใช้คำค้นไม่เกิน 200 หน่วยอักขระ และไม่เกิน 10 คำที่คั่นด้วยช่องว่าง");
            input.current?.focus();
            return;
        }
        if (draft.createdFrom && draft.createdTo && draft.createdFrom > draft.createdTo) {
            setFilterError("วันที่เริ่มต้นต้องไม่เกินวันที่สิ้นสุด");
            return;
        }
        if (draft.contentType && !/^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(draft.contentType.trim())) {
            setFilterError("กรอก MIME เช่น application/pdf หรือเว้นว่าง");
            return;
        }
        const next = {
            ...draft,
            q,
            tag: draft.tag.trim(),
            contentType: draft.contentType.trim(),
        };
        setQueryError("");
        setFilterError("");
        setDraft(next);
        setApplied(next);
        setFilterOpen(false);
        setFeedback("");
    }
    function clearAll() {
        setStatus("all");
        setDraft(empty);
        setApplied({ ...empty });
        setQueryError("");
        setFilterError("");
        setFilterOpen(false);
    }
    function clearQuery() {
        const next = { ...applied, q: "" };
        setApplied(next);
        setDraft(next);
        setQueryError("");
        input.current?.focus();
    }
    function remove(key: keyof Filters) {
        if (key === "q") {
            clearQuery();
            return;
        }
        const next = { ...applied, [key]: "" };
        setApplied(next);
        setDraft((current) => ({ ...next, q: current.q }));
    }
    const visibleFolders = applied.q || scopeDenied || folderList?.key !== folderScope ? [] : folderList.items;
    const active = Object.entries(applied).filter(([, value]) => Boolean(value));
    const filtersDirty = (Object.keys(empty) as (keyof Filters)[]).filter((key) => key !== "q").some((key) => draft[key] !== applied[key]);
    const filterFields = (
        <>
            <label htmlFor="filter-tag">
                Tag แบบตรงค่า
                <Input
                    id="filter-tag"
                    aria-label="Tag แบบตรงค่า"
                    maxLength={64}
                    value={draft.tag}
                    onChange={(e) => setDraft({ ...draft, tag: e.target.value })}
                />
                <small>ต้องตรงทั้งค่าและตัวพิมพ์เล็ก/ใหญ่</small>
            </label>
            <label htmlFor="filter-mime">
                ชนิดไฟล์ (MIME)
                <Input
                    id="filter-mime"
                    aria-label="ชนิดไฟล์ (MIME)"
                    placeholder="เช่น application/pdf"
                    value={draft.contentType}
                    onChange={(e) => setDraft({ ...draft, contentType: e.target.value })}
                />
            </label>
            <label htmlFor="filter-from">
                วันที่เพิ่มตั้งแต่
                <Input
                    id="filter-from"
                    aria-label="วันที่เพิ่มตั้งแต่"
                    type="date"
                    value={draft.createdFrom}
                    onChange={(e) => setDraft({ ...draft, createdFrom: e.target.value })}
                />
            </label>
            <label htmlFor="filter-to">
                ถึงวันที่
                <Input
                    id="filter-to"
                    aria-label="ถึงวันที่"
                    type="date"
                    min={draft.createdFrom || undefined}
                    value={draft.createdTo}
                    onChange={(e) => setDraft({ ...draft, createdTo: e.target.value })}
                />
                <small>รวมวันสิ้นสุด · เวลาไทย (UTC+7)</small>
            </label>
        </>
    );
    return (
        <section className="files-surface">
            <div className="heading documents-heading">
                <div>
                    <h1>พื้นที่เอกสาร</h1>
                    <p>
                        {scope.folderId
                            ? "เฉพาะไฟล์ในโฟลเดอร์นี้ ไม่รวมไฟล์ในโฟลเดอร์ลูก"
                            : scope.departmentId
                              ? `รวมเอกสารในโฟลเดอร์ของหน่วยงาน · ${department ? roleLabel(department.role) : ""}`
                              : "เฉพาะเอกสารที่คุณเข้าถึงได้ · เลือกหน่วยงานก่อนอัปโหลดหรือสร้างโฟลเดอร์"}
                    </p>
                </div>
                <div className="workspace-scope">
                    <label htmlFor="workspace-department">
                        หน่วยงาน
                        <select
                            id="workspace-department"
                            aria-label="หน่วยงาน"
                            value={scope.departmentId}
                            onChange={(e) => props.onDepartment(e.target.value)}
                        >
                            <option value="">ไฟล์ทุกหน่วยงาน</option>
                            {props.departments.map((d) => (
                                <option key={d.id} value={d.id}>
                                    {d.name}
                                </option>
                            ))}
                        </select>
                    </label>
                </div>
                <div className="actions">
                    {writer && (
                        <button className="secondary" onClick={props.onCreateFolder}>
                            <Plus aria-hidden="true" />
                            สร้างโฟลเดอร์
                        </button>
                    )}
                    {(writer || (!scope.departmentId && writers.length > 0)) && (
                        <button
                            className="primary"
                            onClick={() => (scope.departmentId ? props.onUpload() : (setTarget(""), setDepartmentPicker(true)))}
                        >
                            <Upload aria-hidden="true" />
                            อัปโหลดไฟล์
                        </button>
                    )}
                    {props.canManageFolders && (
                        <button
                            className="icon-button secondary"
                            aria-label="จัดการพื้นที่เอกสาร"
                            aria-expanded={actionsOpen}
                            onClick={() => setActionsOpen(true)}
                        >
                            <Ellipsis aria-hidden="true" />
                        </button>
                    )}
                    <UpdatingStatus active={hasResults && loading && !loadingMore && !scopeDenied} />
                    <button className="icon-button" aria-label="รีเฟรชรายการไฟล์" disabled={loading} onClick={() => void load()}>
                        <RefreshCw aria-hidden="true" />
                    </button>
                </div>
            </div>
            {scope.departmentId && (
                <nav className="folder-breadcrumb" aria-label="เส้นทางโฟลเดอร์">
                    <button onClick={props.onAll}>ไฟล์ทุกหน่วยงาน</button>
                    <ChevronRight aria-hidden="true" />
                    {scope.folderId ? (
                        <button onClick={() => props.onDepartment(scope.departmentId)}>{department?.name}</button>
                    ) : (
                        <span aria-current="page">{department?.name}</span>
                    )}
                    {scope.path.length > 3 && (
                        <>
                            <ChevronRight aria-hidden="true" />
                            <button aria-expanded={previousPositions} onClick={() => setPreviousPositions(true)}>
                                ตำแหน่งก่อนหน้า
                            </button>
                        </>
                    )}
                    {scope.path.slice(scope.path.length > 3 ? -2 : 0).map((f) => (
                        <span key={f.id}>
                            <ChevronRight aria-hidden="true" />
                            {f.id === scope.folderId ? (
                                <span aria-current="page">{f.name}</span>
                            ) : (
                                <button onClick={() => props.onFolder(f)}>{f.name}</button>
                            )}
                        </span>
                    ))}
                </nav>
            )}
            {previousPositions && (
                <DialogShell open title="ตำแหน่งก่อนหน้า" size="confirm" dirty={false} onOpenChange={setPreviousPositions}>
                    <h2>ตำแหน่งก่อนหน้า</h2>
                    <nav aria-label="โฟลเดอร์ก่อนหน้า" className="previous-positions">
                        {scope.path.slice(0, -2).map((folder) => (
                            <button
                                className="secondary"
                                key={folder.id}
                                onClick={() => {
                                    setPreviousPositions(false);
                                    props.onFolder(folder);
                                }}
                            >
                                {folder.name}
                            </button>
                        ))}
                    </nav>
                    <DialogClose asChild>
                        <button className="secondary">ปิด</button>
                    </DialogClose>
                </DialogShell>
            )}
            {actionsOpen && (
                <DialogShell
                    open
                    title="จัดการพื้นที่เอกสาร"
                    description="จัดการคลังหน่วยงานและสิทธิ์โฟลเดอร์"
                    dirty={false}
                    onOpenChange={setActionsOpen}
                >
                    <h2>จัดการพื้นที่เอกสาร</h2>
                    <div className="workspace-context-actions">
                        <button
                            className="secondary"
                            onClick={() => {
                                setActionsOpen(false);
                                props.onCreateDepartment();
                            }}
                        >
                            <Plus aria-hidden="true" /> สร้างหน่วยงาน
                        </button>
                        {scope.folderId && !scopeDenied && (
                            <button
                                className="secondary"
                                onClick={() => {
                                    setActionsOpen(false);
                                    props.onFolderAccess();
                                }}
                            >
                                <ShieldCheck aria-hidden="true" /> สิทธิ์โฟลเดอร์
                            </button>
                        )}
                        <DialogClose asChild>
                            <button className="quiet">ปิด</button>
                        </DialogClose>
                    </div>
                </DialogShell>
            )}
            <div className="workspace-results">
                <div className="document-tools">
                    <form className="file-keyword-form" onSubmit={apply} noValidate>
                        <label htmlFor="file-keyword">ค้นหาชื่อไฟล์หรือ tags</label>
                        <div className="search-controls">
                            <Input
                                id="file-keyword"
                                ref={input}
                                value={draft.q}
                                maxLength={200}
                                placeholder="ค้นหาชื่อไฟล์หรือ tags"
                                aria-invalid={Boolean(queryError)}
                                aria-describedby={`search-help${queryError ? " search-error" : ""}`}
                                onChange={(e) => {
                                    setDraft({ ...draft, q: e.target.value });
                                    setQueryError("");
                                }}
                            />
                            <Button type="submit">
                                <Search data-icon="inline-start" aria-hidden="true" />
                                ค้นหา
                            </Button>
                            <button className="secondary" type="button" aria-expanded={filterOpen} onClick={() => setFilterOpen(true)}>
                                <SlidersHorizontal aria-hidden="true" />
                                ตัวกรอง
                                {active.filter(([key]) => key !== "q").length ? ` (${active.filter(([key]) => key !== "q").length})` : ""}
                            </button>
                        </div>
                        <small id="search-help">ค้นจากชื่อและ tags ไม่ค้นเนื้อหาเอกสาร · ต้องพบทุกคำ · ใช้ช่องว่างแบ่งคำ</small>
                        {queryError && (
                            <p id="search-error" className="field-error" role="alert">
                                {queryError}
                            </p>
                        )}
                    </form>
                    {props.departments.length > 0 && (
                        <button
                            className="secondary folder-explorer-trigger"
                            aria-expanded={explorerOpen}
                            onClick={() => setExplorerOpen(true)}
                        >
                            <FolderClosed aria-hidden="true" /> เลือกโฟลเดอร์
                        </button>
                    )}
                </div>
                {showUploadStatuses && (
                    <label className="upload-status-filter">
                        สถานะเอกสาร
                        <select
                            value={status}
                            onChange={(event) => {
                                const value = event.target.value;
                                if (isFileStatusFilter(value)) setStatus(value);
                            }}
                        >
                            {fileStatusFilters.map((value) => (
                                <option key={value} value={value}>
                                    {uploadStatusLabels[value]}
                                </option>
                            ))}
                        </select>
                    </label>
                )}
                {explorerOpen && (
                    <FolderExplorer
                        api={api}
                        departments={props.departments}
                        scope={scope}
                        revision={folderRevision}
                        onDepartment={props.onDepartment}
                        onFolder={props.onFolderScope}
                        onClose={() => setExplorerOpen(false)}
                    />
                )}
                {active.length > 0 && (
                    <div className="applied-filters" aria-label="เงื่อนไขที่ใช้จริง">
                        {active.map(([key, value]) => (
                            <button
                                key={key}
                                className="filter-chip"
                                onClick={() => remove(key as keyof Filters)}
                                aria-label={`ล้าง${key === "q" ? "คำค้น" : key}: ${value}`}
                            >
                                <span>
                                    {key === "q"
                                        ? "คำค้นที่ใช้"
                                        : key === "tag"
                                          ? "Tag"
                                          : key === "contentType"
                                            ? "MIME"
                                            : key === "createdFrom"
                                              ? "ตั้งแต่"
                                              : "ถึง"}
                                    : {value}
                                </span>
                                <X aria-hidden="true" />
                            </button>
                        ))}
                        {(draft.q || applied.q) && (
                            <button className="quiet" onClick={clearQuery}>
                                ล้างคำค้น
                            </button>
                        )}
                        <button className="quiet" onClick={clearAll}>
                            ล้างทั้งหมด
                        </button>
                    </div>
                )}
                {feedback && <Notice>{feedback}</Notice>}
                {scopeDenied && (
                    <StatePanel
                        title="ไม่พบตำแหน่งนี้ในขอบเขตที่คุณเข้าถึงได้"
                        action={
                            <button className="secondary" onClick={props.onAll}>
                                กลับไปไฟล์ทุกหน่วยงาน
                            </button>
                        }
                    >
                        สิทธิ์ของคุณอาจเปลี่ยนแล้ว โปรดเลือกตำแหน่งใหม่
                    </StatePanel>
                )}
                {!scopeDenied && folderKey === folderScope && folderError && (
                    <Notice tone="danger">
                        โหลดโฟลเดอร์ไม่สำเร็จ · {folderError}
                        <button className="secondary" onClick={() => setFolderRetry((value) => value + 1)}>
                            ลองโหลดโฟลเดอร์ใหม่
                        </button>
                    </Notice>
                )}
                {!applied.q && !scopeDenied && folderLoading && folderList?.key !== folderScope && (
                    <section className="folder-list" aria-label="รายการโฟลเดอร์">
                        <h2>โฟลเดอร์{scope.folderId ? "ย่อย" : "ในหน่วยงาน"}</h2>
                        <LoadingSkeleton label="กำลังโหลดโฟลเดอร์…" layout="folders" />
                    </section>
                )}
                {error && !scopeDenied && (
                    <StatePanel
                        error
                        title="โหลดรายการไฟล์ไม่สำเร็จ"
                        action={
                            <button className="secondary" onClick={() => void load()}>
                                ลองใหม่
                            </button>
                        }
                    >
                        {error}
                    </StatePanel>
                )}
                {visibleFolders.length > 0 && (
                    <section className="folder-list" aria-label="รายการโฟลเดอร์">
                        <h2>โฟลเดอร์{scope.folderId ? "ย่อย" : "ในหน่วยงาน"}</h2>
                        <UpdatingStatus active={folderLoading} />
                        <div>
                            {visibleFolders.map((folder) => (
                                <button key={folder.id} className="folder-item" onClick={() => props.onFolder(folder)}>
                                    <FolderClosed aria-hidden="true" />
                                    <span>{folder.name}</span>
                                    <ChevronRight aria-hidden="true" />
                                </button>
                            ))}
                        </div>
                    </section>
                )}
                {loading && !hasResults && !scopeDenied ? (
                    <LoadingSkeleton label="กำลังโหลดเอกสาร…" layout="documents" columns={7} />
                ) : hasResults && !items.length && !scopeDenied ? (
                    <StatePanel
                        title={
                            active.length
                                ? "ไม่พบเอกสารตามเงื่อนไขนี้"
                                : !props.departments.length
                                  ? "ยังไม่มีคลังหน่วยงานที่เข้าถึงได้"
                                  : "ยังไม่มีเอกสารในตำแหน่งนี้"
                        }
                        action={
                            active.length ? (
                                <button className="secondary" onClick={clearAll}>
                                    ล้างเงื่อนไขค้นหา
                                </button>
                            ) : writer ? (
                                <button className="secondary" onClick={props.onUpload}>
                                    เพิ่มเอกสารแรก
                                </button>
                            ) : undefined
                        }
                    >
                        {active.length
                            ? "ลองใช้คำที่สั้นลง หรือล้างเงื่อนไขเพื่อดูรายการอีกครั้ง"
                            : !props.departments.length
                              ? "ติดต่อผู้ดูแลองค์กรเพื่อขอสิทธิ์เข้าถึงคลัง"
                              : "เอกสารที่คุณมีสิทธิ์จะปรากฏที่นี่"}
                    </StatePanel>
                ) : null}
                {items.length > 0 && !scopeDenied && (
                    <>
                        <div className="table-box files-desktop" aria-busy={loading}>
                            <table>
                                <thead>
                                    <tr>
                                        <th>ชื่อเอกสาร</th>
                                        <th>หน่วยงาน</th>
                                        <th className="column-tags">Tags</th>
                                        <th className="column-type">ประเภท</th>
                                        <th>ขนาด</th>
                                        <th className="column-date">วันที่สร้าง</th>
                                        <th>
                                            <span className="sr-only">การจัดการเอกสาร</span>
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {items.map((file) => (
                                        <tr
                                            key={file.id}
                                            className={isUploadAttempt(file) ? "upload-attempt-row" : "file-row"}
                                            data-selected={file.id === props.selectedFileId || undefined}
                                            onClick={
                                                isUploadAttempt(file)
                                                    ? undefined
                                                    : (event) => {
                                                          event.currentTarget.querySelector<HTMLButtonElement>(".filename")?.focus();
                                                          props.onFile(file);
                                                      }
                                            }
                                        >
                                            <td>
                                                {isUploadAttempt(file) ? (
                                                    <>
                                                        <span className="filename">
                                                            <FileKindIcon file={file} />
                                                            <b>{fileName(file)}</b>
                                                        </span>
                                                        <UploadAttemptActions file={file} onAction={openUploadAttempt} />
                                                    </>
                                                ) : (
                                                    <button
                                                        className="filename"
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            props.onFile(file);
                                                        }}
                                                    >
                                                        <FileKindIcon file={file} />
                                                        <span>
                                                            <b>{fileName(file)}</b>
                                                            {file.originalName && file.originalName !== fileName(file) && (
                                                                <small>{file.originalName}</small>
                                                            )}
                                                            <span className="sr-only">ประเภท {fileKind(file)}</span>
                                                            {file.tags && file.tags.length > 0 && (
                                                                <span className="file-inline-tags">
                                                                    {file.tags.slice(0, 3).join(" · ")}
                                                                    {file.tags.length > 3 ? ` +${file.tags.length - 3}` : ""}
                                                                </span>
                                                            )}
                                                        </span>
                                                    </button>
                                                )}
                                            </td>
                                            <td>
                                                {props.departments.find((d) => d.id === file.departmentId)?.name ?? file.department ?? "—"}
                                            </td>
                                            <td className="column-tags">
                                                <div className="tags">
                                                    {file.tags?.slice(0, 3).map((tag) => (
                                                        <span key={tag}>{tag}</span>
                                                    ))}
                                                    {(file.tags?.length ?? 0) > 3 && <span>+{file.tags!.length - 3}</span>}
                                                </div>
                                            </td>
                                            <td className="column-type">{fileKind(file)}</td>
                                            <td className="numeric">{fileSize(file.sizeBytes)}</td>
                                            <td className="column-date">{formatDate(file.createdAt, true)}</td>
                                            <td>
                                                {!isUploadAttempt(file) && (
                                                    <button
                                                        className="icon-button"
                                                        aria-label={`ดูตัวอย่าง ${fileName(file)}`}
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            props.onFile(file, true);
                                                        }}
                                                    >
                                                        <Eye aria-hidden="true" />
                                                    </button>
                                                )}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                        <div className="files-mobile" aria-busy={loading}>
                            {items.map((file) => (
                                <article className={isUploadAttempt(file) ? "file-card upload-attempt-card" : "file-card"} key={file.id}>
                                    {isUploadAttempt(file) ? (
                                        <span className="filename">
                                            <FileKindIcon file={file} />
                                            <b>{fileName(file)}</b>
                                        </span>
                                    ) : (
                                        <button className="filename" onClick={() => props.onFile(file)}>
                                            <FileKindIcon file={file} />
                                            <b>{fileName(file)}</b>
                                        </button>
                                    )}
                                    <p className="file-card-meta">
                                        {fileSize(file.sizeBytes)} ·{" "}
                                        {props.departments.find((d) => d.id === file.departmentId)?.name ?? "หน่วยงาน"}
                                    </p>
                                    <small>{formatDate(file.createdAt, true)}</small>
                                    {isUploadAttempt(file) ? (
                                        <UploadAttemptActions file={file} onAction={openUploadAttempt} />
                                    ) : (
                                        <button
                                            className="icon-button secondary file-card-preview"
                                            aria-label={`ดูตัวอย่าง ${fileName(file)}`}
                                            onClick={() => props.onFile(file, true)}
                                        >
                                            <Eye aria-hidden="true" />
                                        </button>
                                    )}
                                </article>
                            ))}
                        </div>
                    </>
                )}
                <div className="pagination-footer">
                    <p role="status">
                        {hasResults && !scopeDenied ? `แสดง ${items.length} รายการที่โหลดแล้ว` : ""}
                        {cursor ? " · ยังมีรายการเพิ่มเติม" : ""}
                    </p>
                    {cursor && !scopeDenied && (
                        <button className="secondary load-more" disabled={loading} onClick={() => void load(cursor)}>
                            {loadingMore ? "กำลังโหลดไฟล์เพิ่ม…" : "โหลดไฟล์เพิ่ม"}
                        </button>
                    )}
                </div>
            </div>
            {filterOpen && (
                <DialogShell
                    open
                    title="ตัวกรองไฟล์"
                    dirty={filtersDirty}
                    onOpenChange={(open) => {
                        if (!open) {
                            setFilterOpen(false);
                            setDraft((current) => ({ ...applied, q: current.q }));
                            setFilterError("");
                        }
                    }}
                >
                    <h2>ตัวกรองไฟล์</h2>
                    <p>ใช้ร่วมกับคำค้นที่กำลังกรอกและตำแหน่งปัจจุบัน</p>
                    <form className="filter-form" onSubmit={apply}>
                        {filterFields}
                        {filterError && <Notice tone="danger">{filterError}</Notice>}
                        <div className="dialog-actions">
                            <DialogClose asChild>
                                <button type="button" className="secondary">
                                    ยกเลิก
                                </button>
                            </DialogClose>
                            <button className="secondary" type="button" onClick={clearAll}>
                                ล้างทั้งหมด
                            </button>
                            <button className="primary" type="submit">
                                ใช้ตัวกรอง
                            </button>
                        </div>
                    </form>
                </DialogShell>
            )}
            {uploadAttempt && (
                <UploadAttemptDialog
                    api={api}
                    file={uploadAttempt.file}
                    action={uploadAttempt.action}
                    original={uploadAttempt.original}
                    onCheckAgain={() => void checkUpload(uploadAttempt.file)}
                    onClose={() => setUploadAttempt(null)}
                    fallbackFocus={() => input.current}
                    onRefresh={() => void load()}
                    onRemoved={() => {
                        setItems((previous) => previous.filter((file) => file.id !== uploadAttempt.file.id));
                        if (uploadAttempt.action === "discard") setFeedback("นำรายการออกแล้ว ระบบจะเก็บกวาดตามรอบ");
                        void load();
                    }}
                />
            )}
            {departmentPicker && (
                <DialogShell open title="เลือกหน่วยงานสำหรับอัปโหลด" dirty={false} onOpenChange={setDepartmentPicker}>
                    <h2>เลือกหน่วยงานสำหรับอัปโหลด</h2>
                    <p>เปิดคลังที่คุณเขียนได้ก่อนเลือกไฟล์</p>
                    <label htmlFor="upload-department">
                        หน่วยงาน
                        <select
                            id="upload-department"
                            aria-label="หน่วยงานสำหรับอัปโหลด"
                            value={target}
                            onChange={(e) => setTarget(e.target.value)}
                        >
                            <option value="">เลือกหน่วยงาน</option>
                            {writers.map((d) => (
                                <option key={d.id} value={d.id}>
                                    {d.name}
                                </option>
                            ))}
                        </select>
                    </label>
                    <div className="dialog-actions">
                        <DialogClose asChild>
                            <button className="secondary">ยกเลิก</button>
                        </DialogClose>
                        <button
                            className="primary"
                            disabled={!target}
                            onClick={() => {
                                setDepartmentPicker(false);
                                props.onDepartment(target);
                            }}
                        >
                            เปิดคลังหน่วยงาน
                        </button>
                    </div>
                </DialogShell>
            )}
        </section>
    );
}
