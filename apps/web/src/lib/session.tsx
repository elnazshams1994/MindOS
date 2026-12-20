import { unsubscribeThisDevice } from '../components/PushSettings';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { request, setAccessToken, tryRefresh, type Me } from './api';

interface SessionValue {
  me: Me | null;
  loading: boolean;
  reload: () => Promise<void>;
  signedIn: (accessToken: string) => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    try {
      setMe(await request<Me>('GET', '/me'));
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
    setMe(null);
  }, []);

  return <Ctx.Provider value={{ me, loading, reload, signedIn, logout }}>{children}</Ctx.Provider>;
}

export function useSession() {
  const v = useContext(Ctx);
  if (!v) throw new Error('SessionProvider missing');
  return v;
}
