import { useEffect, useState } from 'react';
import { readModelMemory, readProcessorOnly } from './nativeMemory';
import { useLanStore } from '../../stores/lanStore';

/** This computer's memory in MB (undefined while waiting, null if unknown), its live LAN lending switch, and whether the models run on the processor. */
export function useNativeRecommendationInputs(): { memoryMB: number | null | undefined; lending: boolean; onProcessor: boolean } {
  const [memoryMB, setMemoryMB] = useState<number | null | undefined>(undefined);
  const [onProcessor, setOnProcessor] = useState(false);
  const lending = useLanStore((s) => s.enabled);
  useEffect(() => {
    let mounted = true;
    void readModelMemory().then((value) => { if (mounted) setMemoryMB(value); });
    void readProcessorOnly().then((on) => { if (mounted) setOnProcessor(on); });
    return () => { mounted = false; };
  }, []);
  return { memoryMB, lending, onProcessor };
}
