import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";

// The fragment is replaced out of the address at once, so Back does not restore it and no URL, title or link holds it.
function useTakenFragment(read: (fragment: string) => string | null): string | null {
  const { hash, pathname, search } = useLocation();
  const navigate = useNavigate();
  const [token, setToken] = useState(() => read(hash.slice(1)) || null);
  useEffect(() => {
    if (hash === "") return;
    // A second link opened on the same page replaces the first.
    setToken(read(hash.slice(1)) || null);
    void navigate(pathname + search, { replace: true });
  }, [hash, pathname, search, navigate, read]);
  return token;
}

const named = (fragment: string): string | null => new URLSearchParams(fragment).get("token");
const whole = (fragment: string): string => fragment;

export const useMailedToken = (): string | null => useTakenFragment(named);

/** A link whose whole fragment is the token: the server's command prints one, and an invitation is one. */
export const usePrintedToken = (): string | null => useTakenFragment(whole);
