import { unsubscribeThisDevice } from '../components/PushSettings';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { request, setAccessToken, tryRefresh, type Me } from './api';

interface SessionValue {
  me: Me | null;
  loading: boolean;
  reload: () => Promise<void>;
  signedIn: (accessToken: string) => Promise<void>;
  logout: () => Promise<void>;
  /** The clinic/role chooser is open over the current panel; the session keeps its membership until another is picked. */
  choosing: boolean;
  setChoosing: (open: boolean) => void;
}

const Ctx = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [choosing, setChoosing] = useState(false);

  const reload = useCallback(async () => {
    try {
      let next = await request<Me>('GET', '/me');
      // One membership means nothing to choose: open it. Platform staff still choose, as they also have their own panel.
      const only = next.memberships.length === 1 && !next.activeMembership && !next.platformRole ? next.memberships[0] : undefined;
      if (only) {
        try {
          await request('POST', '/me/active-membership', { membershipId: only.id });
          next = await request<Me>('GET', '/me');
        } catch { /* fall back to the chooser, which shows the error on a manual try */ }
      }
      setMe(next);
    } catch {
      setMe(null);
    }
  }, []);

  useEffect(() => {
    (async () => {
      if (await tryRefresh()) await reload();
      setLoading(false);
    })();
  }, [reload]);

  const signedIn = useCallback(async (token: string) => {
    setAccessToken(token);
    await reload();
  }, [reload]);

  const logout = useCallback(async () => {
    await unsubscribeThisDevice(); // the server also stops pushes to a signed-out session
    await request('POST', '/auth/logout').catch(() => {});
    setAccessToken(null);
    setChoosing(false);
    setMe(null);
  }, []);

  return <Ctx.Provider value={{ me, loading, reload, signedIn, logout, choosing, setChoosing }}>{children}</Ctx.Provider>;
}

export function useSession() {
  const v = useContext(Ctx);
  if (!v) throw new Error('SessionProvider missing');
  return v;
}
