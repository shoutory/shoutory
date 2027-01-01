import { useState } from "react";

const initialOf = (name: string) => [...name.trim()][0]?.toLocaleUpperCase() ?? "";

/** Where a workspace's picture is read from, or nothing while it has none. */
export const workspacePicture = ({ id, avatar }: { id: string; avatar: string | null }) =>
  avatar ? `/api/v1/workspaces/${id}/media/${avatar}/derivatives/thumb` : null;

/** The person's own picture, named by when it was kept, so that a new one is read anew. */
export const personPicture = (at: string | null) =>
  at ? `/api/v1/me/avatar?v=${encodeURIComponent(at)}` : null;

const SIZES = { 24: "size-6 text-sm", 32: "size-8 text-sm", 64: "size-16 text-xl" };

/** A picture of a person or a workspace, or the first letter of the name when there is none or it cannot be shown. */
export function Avatar({
  name,
  src,
  size = 32,
  testId = "avatar",
}: {
  name: string;
  /** The picture's address; none shows the letter. */
  src: string | null;
  size?: keyof typeof SIZES;
  testId?: string;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  return (
    <span
      aria-hidden="true"
      data-testid={testId}
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-surface-2 font-medium ${SIZES[size]}`}
    >
      {src && broken !== src ? (
        <img
          src={src}
          alt=""
          width={size}
          height={size}
          className="size-full object-cover"
          onError={() => setBroken(src)}
        />
      ) : (
        initialOf(name)
      )}
    </span>
  );
}
