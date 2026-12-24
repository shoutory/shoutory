import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";

// The fragment is replaced out of the address at once, so Back does not restore it and no URL, title or link holds it.
function useTakenFragment(read: (fragment: string) => string | null): string | null {
  const { hash, pathname, search } = useLocation();
  const navigate = useNavigate();
  const [token] = useState(() => read(hash.slice(1)) || null);
  useEffect(() => {
    if (hash !== "") void navigate(pathname + search, { replace: true });
  }, [hash, pathname, search, navigate]);
  return token;
}

export const useMailedToken = (): string | null =>
  useTakenFragment((fragment) => new URLSearchParams(fragment).get("token"));

/** The server's command prints a link whose whole fragment is the token. */
export const usePrintedToken = (): string | null => useTakenFragment((fragment) => fragment);
