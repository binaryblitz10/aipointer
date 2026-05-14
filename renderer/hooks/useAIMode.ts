import { useEffect, useState } from 'react';
import { ipc } from '../lib/ipc';

export function useAIMode(initialActive = false): { active: boolean } {
  const [active, setActive] = useState(initialActive);

  useEffect(() => {
    const offStart = ipc.onAIModeStart(() => setActive(true));
    const offEnd = ipc.onAIModeEnd(() => setActive(false));
    return () => {
      offStart();
      offEnd();
    };
  }, []);

  return { active };
}
