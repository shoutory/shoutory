import { useLocation, useNavigate } from "react-router";
import { signInPath } from "./return-to";

/** Sends the person to sign in, to come back to this page afterwards. */
export function useSignIn() {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  return () => void navigate(signInPath(pathname + search));
}
