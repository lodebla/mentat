import { createContext } from 'react';

/** True under the conversation a tab keeps showing read-only: its artifacts may be read, but no interaction is saved. */
export const ArtifactsReadOnly = createContext(false);

/** The presentation that owns a lab's pending interaction, even when another tab switches sessions. */
export const ArtifactSession = createContext<string | null>(null);
