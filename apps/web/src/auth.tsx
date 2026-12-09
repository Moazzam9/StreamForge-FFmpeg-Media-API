import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { User } from "@streamforge/shared";
import { api, ApiError } from "./api";

type Session =
  | { kind: "loading" }
  | { kind: "anonymous" }
  | { kind: "authenticated"; user: User };

interface AuthContextValue {
  session: Session;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session>({ kind: "loading" });

  // Restore the session from the refresh cookie on first load.
  useEffect(() => {
    let cancelled = false;
    api
      .refresh()
      .then((res) => {
        if (!cancelled) {
          setSession({ kind: "authenticated", user: res.user });
        }
      })
      .catch((err) => {
        if (cancelled) return;
        // 401 = no/expired session → show login. Anything else (API down)
        // also lands on login but the dashboard health banner explains why.
        void err;
        setSession({ kind: "anonymous" });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const res = await api.login(email, password);
    setSession({ kind: "authenticated", user: res.user });
  }, []);

  const register = useCallback(async (email: string, password: string) => {
    const res = await api.register(email, password);
    setSession({ kind: "authenticated", user: res.user });
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch (err) {
      // Even if the call fails, drop the local session — the cookie may
      // already be invalid.
      if (!(err instanceof ApiError && err.status === 401)) throw err;
    }
    setSession({ kind: "anonymous" });
  }, []);

  const value = useMemo(
    () => ({ session, login, register, logout }),
    [session, login, register, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
