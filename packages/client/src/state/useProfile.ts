import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { UserProfile } from '@scruple-talk/shared';
import { profilePool } from '../lib/profile-pool';

const noopSubscribe = () => () => {};

export function useProfile(pubkey: string | null | undefined): UserProfile | null {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!pubkey) return () => {};
      return profilePool.subscribePubkey(pubkey, onStoreChange);
    },
    [pubkey],
  );

  const getSnapshot = useCallback(
    () => (pubkey ? profilePool.getCached(pubkey) : null),
    [pubkey],
  );

  const profile = useSyncExternalStore(
    pubkey ? subscribe : noopSubscribe,
    getSnapshot,
    getSnapshot,
  );

  useEffect(() => {
    if (pubkey) {
      profilePool.request([pubkey]);
    }
  }, [pubkey]);

  return profile;
}

export function useHydrateProfiles(pubkeys: readonly string[]): void {
  const key = pubkeys.join(',');
  useEffect(() => {
    if (pubkeys.length > 0) {
      profilePool.request(pubkeys);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}
