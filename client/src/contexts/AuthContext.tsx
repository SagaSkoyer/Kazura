import { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import type { User } from '@/lib/user';
import { UNAUTHORIZED_EVENT } from '@/lib/queryClient';

interface AuthContextType {
  user: User | null;
  login: (user: User) => void;
  logout: () => void;
  updateUser: (updates: Partial<User>) => void;
  isLoading: boolean;
  isAuthenticated: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

/**
 * Who the user is according to the server.
 *
 * This used to keep the user's id in localStorage and hand it back to the API
 * on every request, which meant anyone could edit the number and act as anyone
 * else. Identity now lives in an httpOnly session cookie the browser attaches
 * on its own: page JavaScript cannot read it, cannot forge it, and cannot pick
 * a different user. `user.id` is still used to build URLs — the server checks
 * those against the session and rejects a mismatch — but nothing about the
 * signed-in identity is stored client-side any more.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    // The cookie is the whole session: ask the server who it belongs to.
    // A 401 simply means signed out.
    fetch('/api/auth/user', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.user) setUser(data.user);
      })
      .catch(() => {
        // Offline or the API is down — treated as signed out until it answers.
      })
      .finally(() => {
        setIsLoading(false);
      });
  }, []);

  // An expired or revoked session shows up as a 401 on whatever request
  // happened to fire first. Drop the user so the app falls back to the login
  // page rather than rendering signed-in chrome over failing queries.
  useEffect(() => {
    const onUnauthorized = () => setUser(null);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  const login = (user: User) => {
    // The session cookie arrived with the sign-in response; this is only the
    // in-memory copy the UI renders from.
    setUser(user);
  };

  const updateUser = (updates: Partial<User>) => {
    setUser(prev => prev ? { ...prev, ...updates } : prev);
  };

  const logout = () => {
    setUser(null);
    // Revokes the session server-side and clears the cookie. Fire-and-forget:
    // the local state is already signed out either way.
    fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});
    // Left over from the pre-session scheme, where this key *was* the login.
    // Clearing it means an upgraded browser does not keep a stale id around.
    localStorage.removeItem('userId');
  };

  return (
    <AuthContext.Provider value={{
      user,
      login,
      logout,
      updateUser,
      isLoading,
      isAuthenticated: !!user
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
