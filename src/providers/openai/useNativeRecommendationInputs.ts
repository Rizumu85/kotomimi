import { useEffect, useState } from 'react';
import { readModelMemory } from './nativeMemory';
import { useLanStore } from '../../stores/lanStore';

/** This computer's memory in MB (undefined while waiting, null if unknown), and its live LAN lending switch. */
export function useNativeRecommendationInputs(): { memoryMB: number | null | undefined; lending: boolean } {
  const [memoryMB, setMemoryMB] = useState<number | null | undefined>(undefined);
  const lending = useLanStore((s) => s.enabled);
  useEffect(() => {
    let mounted = true;
    void readModelMemory().then((value) => { if (mounted) setMemoryMB(value); });
    return () => { mounted = false; };
  }, []);
  return { memoryMB, lending };
}
