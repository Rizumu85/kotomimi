import { LanSharingSection } from '../../components/LanSharing/LanSharingSection';
import { ModelStorageSection } from '../../components/ModelStorage/ModelStorageSection';
import type { SettingsProps } from '../../lib/provider/types';
// Type only: `localai.ts` imports this view, and a value import back would close a cycle.
import type { LocalAISettings as S } from './localai';
import './LocalAISettings.scss';

/**
 * Fork: what the provider's own page holds besides the stages. The stages —
 * where each runs, and its model — are the cards under the provider
 * (`LocalAIAssist`), the same in both layouts; here are the two things that
 * belong to no single stage: sharing this computer's models with other
 * devices, and where those models are kept.
 */
export function LocalAISettingsView({ disabled = false }: SettingsProps<S>) {
  return (
    <div className="kt-stages">
      <LanSharingSection disabled={disabled} />
      <ModelStorageSection disabled={disabled} />
    </div>
  );
}
