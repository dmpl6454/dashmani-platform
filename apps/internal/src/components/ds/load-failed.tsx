"use client";

/**
 * The "this didn't load" state. A failed request must never be drawn as an empty list or
 * as "not found": those tell the reader something about the data that is not true.
 */
export function LoadFailed({
  what = "This page",
  onRetry,
  className = "",
}: {
  /** What failed to load, as the subject of the sentence: "Teams", "This employee". */
  what?: string;
  onRetry?: () => void;
  className?: string;
}) {
  return (
    <div role="alert" className={`px-5 py-12 text-center text-[13px] text-ds-t2 ${className}`}>
      <p>{what} couldn&apos;t be loaded. Check your connection and try again.</p>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 inline-flex items-center justify-center h-10 px-4 rounded-[6px] border border-ds-line2 bg-ds-inset text-ds-text text-[12.5px] font-medium hover:border-ds-line4"
        >
          Try again
        </button>
      )}
    </div>
  );
}
