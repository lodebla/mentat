import { createContext } from 'react';

/** True under the conversation a tab keeps showing read-only: its artifacts may be read, but no interaction is saved. */
export const ArtifactsReadOnly = createContext(false);
