import { createContext } from 'react';

/** True under the conversation a tab keeps showing read-only: its artifacts may be read, but no interaction is saved. */
export const ArtifactsReadOnly = createContext(false);

/** Only labs in the current conversation participate. A turn waits for choices made before sending. */
export const LabSaves = createContext<Set<() => Promise<boolean> | undefined> | null>(null);
