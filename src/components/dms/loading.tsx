import { Skeleton } from "@/components/ui/skeleton";

type LoadingLayout = "documents" | "table" | "cards" | "form" | "folders" | "preview";

export function LoadingSkeleton({
    label,
    layout,
    columns = 4,
    rows = 3,
}: {
    label: string;
    layout: LoadingLayout;
    columns?: number;
    rows?: number;
}) {
    const table = layout === "documents" || layout === "table";
    return (
        <div className="dms-loading" data-layout={layout}>
            <span role="status" className="sr-only">
                {label}
            </span>
            <div className="dms-loading-shapes" aria-hidden="true">
                {table && (
                    <div className="dms-loading-row dms-loading-head">
                        {Array.from({ length: columns }, (_, index) => (
                            <Skeleton key={index} />
                        ))}
                    </div>
                )}
                {Array.from({ length: layout === "preview" ? 1 : rows }, (_, index) => (
                    <div className="dms-loading-row" key={index}>
                        <Skeleton />
                        {table ? (
                            Array.from({ length: columns - 1 }, (_, cell) => <Skeleton key={cell} />)
                        ) : layout !== "preview" && layout !== "folders" ? (
                            <Skeleton />
                        ) : null}
                    </div>
                ))}
            </div>
        </div>
    );
}

export function UpdatingStatus({ active }: { active: boolean }) {
    return (
        <span className="dms-updating" role="status">
            {active ? "กำลังอัปเดต…" : ""}
        </span>
    );
}
