import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import type { AuthResponse, User, UserRole } from '../api/types';

const STORAGE_KEY = 'tomato_live_auth';

interface AuthContextValue {
  token: string | null;
  user: User | null;
  setAuth: (auth: AuthResponse) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function readStoredAuth(): { token: string | null; user: User | null } {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return { token: null, user: null };
    const parsed = JSON.parse(raw) as AuthResponse;
    if (typeof parsed.token === 'string' && parsed.user?.id) {
      return { token: parsed.token, user: parsed.user };
    }
    return { token: null, user: null };
  } catch {
    return { token: null, user: null };
  }
}

export function roleHomePath(role: UserRole): string {
  switch (role) {
    case 'customer':
      return '/customer';
    case 'restaurant':
      return '/restaurant';
    case 'rider':
      return '/rider';
    case 'admin':
      return '/admin';
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [auth, setAuthState] = useState<{ token: string | null; user: User | null }>(() =>
    readStoredAuth(),
  );

  const setAuth = useCallback((next: AuthResponse) => {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    setAuthState({ token: next.token, user: next.user });
  }, []);

  const logout = useCallback(() => {
    sessionStorage.removeItem(STORAGE_KEY);
    setAuthState({ token: null, user: null });
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      token: auth.token,
      user: auth.user,
      setAuth,
      logout,
    }),
    [auth.token, auth.user, setAuth, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return ctx;
}
